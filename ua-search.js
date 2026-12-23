(function (root) {
 'use strict';
 function debugRecord(stage,d){
  try{
   var key='uas_debug_v1', rows=JSON.parse(root.localStorage.getItem(key)||'[]');
   if(!Array.isArray(rows))rows=[];
   rows.unshift({time:new Date().toISOString(),stage:stage,version:'1.5.68',data:d});
   root.localStorage.setItem(key,JSON.stringify(rows.slice(0,20)));
  }catch(e){}
 }
 function decode(value) {
  if (typeof value !== 'string' || value.slice(-2) !== '==') return value;
  var bytes = atob(value.slice(0, -2)), out = '';
  if (bytes.length < 2) throw Error('Порожні дані Tortuga');
  for (var i = 1; i < bytes.length; i++)
   out += String.fromCharCode(bytes.charCodeAt(i) ^ ((bytes.charCodeAt(0) + 7 * (i - 1) + 13) % 256));
  try { return decodeURIComponent(escape(out)); } catch (e) { return out; }
 }
 function parse(html) {
  var start = html.indexOf('new TortugaCore(');
  if (start < 0) throw Error('Параметри TortugaCore не знайдено');
  var source = html.slice(start), options = {};
  ['file', 'st', 'fbu'].forEach(function (key) {
   var re = new RegExp('(?:^|[,{\\s])(?:"' + key + '"|\'' + key + '\'|' + key + ')\\s*:\\s*("(?:\\\\.|[^"\\\\])*")');
   var match = re.exec(source);
   if (match) options[key] = decode(JSON.parse(match[1]));
  });
  if (!options.file) throw Error('Поле file не знайдено');
  var tree;
  try { tree = JSON.parse(options.file); }
  catch (e) { tree = [{title: 'Відео', file: options.file}]; }
  if (!Array.isArray(tree)) throw Error('Невідомий формат каталогу');
  var episodes = [], isSeries = tree.some(function (node) { return node && Array.isArray(node.folder); });
  function walk(nodes, season) {
   nodes.forEach(function (node, index) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.folder)) {
     walk(node.folder, String(node.season || node.number || season || index + 1));
     return;
    }
    if (typeof node.file !== 'string') return;
    var voices = [], re = /(?:\{([^{}]*)\})?(https?:\/\/[^\s{}(),]+\.m3u8(?:\?[^\s{}(),]*)?)(?:\(subtitle:([^)]*)\))?/gi, m;
    while ((m = re.exec(node.file))) {
     var subs = [], sr = /\[([^\]]+)\](https?:\/\/[^,\s]+)/g, sm;
     while ((sm = sr.exec(m[3] || ''))) subs.push({label: sm[1], url: sm[2]});
     voices.push({name: m[1] || 'Оригінал', url: m[2], subtitles: subs});
    }
    if (voices.length) episodes.push({
     id: String(node.id || season + '-' + (node.number || index + 1)),
     season: String(season || '1'), number: String(node.number || index + 1),
     title: node.title || 'Серія ' + (index + 1), poster: node.poster || '', voices: voices
    });
   });
  }
  walk(tree, '');
  if (!episodes.length) throw Error('HLS-посилань у каталозі немає');
  return {episodes: episodes, isSeries: isSeries, st: options.st || ''};
 }
 function denial(value) {
  var code=value&&typeof value==='object'?(value.status||value.statusCode||value.code||value.message):value;
  var match=/^(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?(401|403|429)\b/i.exec(String(code||'').trim());
  return match?Number(match[1]):0;
 }
 function accessFailure(code) {
  var err=Error(playbackAccessError(code)+' (HTTP '+code+')');
  err.status=code;return err;
 }
 // Record presence only. Never store the query string or its values.
 function playerQueryFlags(url) {
  try {
   var search=new URL(url).search;
   return 'na='+Number(/[?&]na=[^&]+/.test(search))+' ls='+Number(/[?&]ls=[^&]+/.test(search));
  } catch(e) { return 'unknown'; }
 }
 // Android 1.14 may return a serialized {body,headers,currentUrl} without a status.
 // Keep the response envelope local. Only the fields below may reach player diagnostics.
 function readPlayerReply(raw,url,info,failed){
  info.rawType=raw===null?'null':typeof raw;
  info.callback=failed?'error':'success';
  var value=raw;
  if(typeof raw==='string'&&/^\s*\{/.test(raw)){
   try{
    var parsed=JSON.parse(raw);
    if(parsed&&(typeof parsed.body==='string'||typeof parsed.data==='string'||parsed.status||parsed.statusCode))value=parsed;
   }catch(ignore){}
  }
  var obj=value&&typeof value==='object'?value:{};
  var status=Number(obj.status||obj.statusCode||(failed&&/^\d{3}$/.test(String(value))?value:0));
  info.status=status>=100&&status<=599&&status%1===0?status:'unknown';
  var field=typeof obj.body==='string'?'body':typeof obj.data==='string'?'data':'';
  info.replyFormat=(value!==raw?'json':info.rawType)+(field?'.'+field:'');
  var headers=obj.headers||{},ct=headers['content-type']||headers['Content-Type'];
  info.contentType=typeof ct==='string'&&/^[a-z]+\/[a-z0-9.+-]+(?:\s*;|$)/i.test(ct)?ct.split(';')[0].trim().toLowerCase():'unknown';
  info.finalUrlChange='unknown';
  if(typeof obj.currentUrl==='string'&&obj.currentUrl){
   try{
    var start=new URL(url),end=new URL(obj.currentUrl);
    info.finalUrlChange=start.origin!==end.origin?'origin':start.pathname!==end.pathname?'path':start.search!==end.search?'query':'none';
   }catch(ignore){}
  }
  info.redirect=typeof obj.redirected==='boolean'?(obj.redirected?'yes':'no'):
   info.finalUrlChange==='unknown'?'unknown':info.finalUrlChange==='none'?'not observed':'URL changed';
  var body=field?obj[field]:value;
  info.dataType=typeof body;
  return body;
 }
 function playerSummary(info){
  return {path:info.path,replyFormat:info.replyFormat||'unknown',callback:info.callback||'unknown',
   httpStatus:info.status||'unknown',contentType:info.contentType||'unknown',
   redirect:info.redirect||'unknown',finalUrlChange:info.finalUrlChange||'unknown'};
 }
 function get(url, responseInfo) {
  return new Promise(function (resolve, reject) {
   var started=Date.now(), info=responseInfo||{};
   var request = new Lampa.Reguest(), done = false;
   var options={dataType:'text',headers:/^https:\/\/zetvideo\.net\//i.test(url)?{Referer:'https://uafix.net/'}:{}};
   if(responseInfo){
    var path=new URL(url).pathname;
    info.path=tortugaPath.test(path)?path:'unknown';
    if(Lampa.Platform&&typeof Lampa.Platform.is==='function'&&Lampa.Platform.is('android'))options.returnHeaders=true;
   }
   var timer = setTimeout(function () { finish(Error('Таймаут завантаження')); }, 15000);
   function finish(error, data) {
    if (done) return;
    done = true; clearTimeout(timer);
    info.elapsedMs=Date.now()-started;
    var host='unknown';try{var h=new URL(url).hostname;if(/^(?:www\.)?(?:uaserials\.com|tortuga\.tw)$/.test(h))host=h;}catch(e){}
    var record={host:host,playerParams:responseInfo?playerQueryFlags(url):undefined,outcome:error?'failed':'received',elapsedMs:info.elapsedMs,rawType:info.rawType||'unknown',dataType:info.dataType||'unknown',status:info.status||'unknown',contentType:info.contentType||'unknown',length:typeof data==='string'?data.length:0};
    if(responseInfo){
     var summary=playerSummary(info);
     Object.keys(summary).forEach(function(key){record[key]=summary[key];});
    }
    debugRecord('http',record);
    if (error) reject(error); else resolve(data);
   }
   try {
    request.native(url, function (raw) {
     if(done)return;
     var text;
     if(responseInfo)text=readPlayerReply(raw,url,info,false);
     else {
      text=typeof raw==='string'?raw:raw&&raw.data;
      info.rawType=raw===null?'null':typeof raw;
      info.dataType=raw&&typeof raw==='object'?typeof raw.data:'n/a';
      var status=raw&&typeof raw==='object'?Number(raw.status||raw.statusCode):0;
      info.status=status>=100&&status<=599?status:'unknown';
      var headers=raw&&typeof raw==='object'&&raw.headers;
      var ct=headers&&typeof headers==='object'&&(headers['content-type']||headers['Content-Type']);
      info.contentType=typeof ct==='string'&&/^[a-z]+\/[a-z0-9.+-]+(?:\s*;|$)/i.test(ct)?ct.split(';')[0]:'unknown';
     }
     if(denial(info.status))return finish(accessFailure(info.status));
     if (typeof text !== 'string') return finish(Error('Сервер повернув не текст'));
     var bodyCode=text.length<512?denial(text):0;
     if(bodyCode&&!responseInfo){info.status=bodyCode;return finish(accessFailure(bodyCode));}
     finish(null, text);
    }, function (err) {
     if(done)return;
     if(responseInfo)readPlayerReply(err,url,info,true);
     var code=denial(info.status)||denial(err);
     if(code&&!responseInfo)info.status=code;
     finish(code?accessFailure(code):Error('Не вдалося завантажити сторінку'));
    }, false, options);
   } catch (e) { finish(e); }
  });
 }
 // Accept only player URLs supplied by the source. Never rewrite a denied path.
 var tortugaPath=/^\/(?:embed|vod|usp|usped)\/\d+\/?$/;
 function tortuga(url, base) {
  try {
   var u = new URL(url, base);
   return u.protocol === 'https:' && /^(?:www\.)?tortuga\.tw$/i.test(u.hostname) && !u.username && !u.password && !u.port && tortugaPath.test(u.pathname) ? u.href : '';
  } catch (e) { return ''; }
 }
 var cryptoPromise;
 function cryptoReady() {
  if (root.CryptoJS && root.CryptoJS.PBKDF2 && root.CryptoJS.algo.SHA512) return Promise.resolve(root.CryptoJS);
  if (cryptoPromise) return cryptoPromise;
  cryptoPromise = new Promise(function (resolve, reject) {
   var script = document.createElement('script'), done = false;
   var timer = setTimeout(function () { finish(Error('Таймаут бібліотеки дешифрування')); }, 15000);
   function finish(error) {
    if (done) return;
    done = true; clearTimeout(timer);
    script.onload = script.onerror = null;
    if (script.parentNode) script.parentNode.removeChild(script);
    if (error) reject(error); else resolve(root.CryptoJS);
   }
   script.src = 'https://uaserials.com/templates/common/js/crypto-js.min.js?v3.1.9-1';
   script.onload = function () {
    finish(root.CryptoJS && root.CryptoJS.PBKDF2 && root.CryptoJS.algo.SHA512 ? null : Error('Бібліотека дешифрування недоступна'));
   };
   script.onerror = function () { finish(Error('Не вдалося завантажити бібліотеку дешифрування')); };
   document.head.appendChild(script);
  }).catch(function (error) { cryptoPromise = null; throw error; });
  return cryptoPromise;
 }
 function decryptControl(raw, crypto) {
  var payload = JSON.parse(raw);
  var salt = crypto.enc.Hex.parse(payload.salt);
  var iv = crypto.enc.Hex.parse(payload.iv);
  var key = crypto.PBKDF2('297796CCB81D255125', salt, {
   hasher: crypto.algo.SHA512, keySize: 8, iterations: 999
  });
  var plain = crypto.AES.decrypt(payload.ciphertext, key, {iv: iv}).toString(crypto.enc.Utf8);
  return JSON.parse(plain.replace(/\\/g, ''));
 }
 function locate(html, base) {
  var doc = new DOMParser().parseFromString(html, 'text/html');
  var control = doc.querySelector('player-control[data-tag1],player-control[data-tag2]');
  if (control) {
   return cryptoReady().then(function (crypto) {
    var tabs = [];
    ['data-tag1', 'data-tag2'].forEach(function (attribute) {
     var raw = control.getAttribute(attribute);
     if (!raw) return;
     var decoded = decryptControl(raw, crypto);
     if (!Array.isArray(decoded)) throw Error('Невідомий формат player-control');
     tabs = tabs.concat(decoded);
    });
    var defaultTab = control.getAttribute('data-default') || 'Плеєр';
    var candidates = tabs.filter(function (tab) {
     return tab && !/трейлер|trailer|тизер|teaser|промо|promo/i.test(tab.tabName || '') && tortuga(tab.url, base);
    });
    candidates.sort(function (a, b) {
     return Number(b.tabName === defaultTab) - Number(a.tabName === defaultTab);
    });
    // A secondary tab with a direct URL must not hide the default movie's audio menu.
    if (!candidates.length || candidates[0].tabName!==defaultTab) {
     var audioTab=tabs.filter(function(tab){return tab&&tab.tabName===defaultTab&&!tab.seasons&&Array.isArray(tab.episodes)&&!/трейлер|trailer|тизер|teaser|промо|promo/i.test(tab.tabName||'');})[0];
     if(audioTab){
      var tracks=[];
      audioTab.episodes.forEach(function(ep){
       if(!ep||typeof ep.title!=='string'||!ep.title.trim())return;
       var address=tortuga(ep.url,base),name=ep.title.trim();
       if(address&&!tracks.some(function(v){return v.name===name;}))tracks.push({name:name,page:address});
      });
      if(tracks.length)return {deferredAudio:true,isSeries:false,episodes:[{id:1,season:1,number:1,voices:tracks}]};
     }
    }
    if (!candidates.length) {
     var frames=doc.querySelectorAll('iframe'), publicFrames=0;
     for(var k=0;k<frames.length;k++){if(frames[k].hasAttribute('src')||frames[k].hasAttribute('data-src'))publicFrames++;}
     var diagnostic={htmlLength:html.length,controls:doc.querySelectorAll('player-control').length,frames:frames.length,framesWithSource:publicFrames,tabs:tabs.length,candidates:candidates.length};
     if(typeof console!=='undefined'&&console.log)console.log('[UA Search 1.5.68] Locate diagnostic',JSON.stringify(diagnostic));
     tabs.slice(0,8).forEach(function(tab,index){
      var reason='unknown';
      if(!tab||typeof tab!=='object')reason='invalid-tab';
      else if(/трейлер|trailer|тизер|teaser|промо|promo/i.test(tab.tabName||''))reason='trailer-or-promo';
      else if(typeof tab.url!=='string'||!tab.url.trim()){
       var voices=(!tab.seasons&&Array.isArray(tab.episodes))?tab.episodes.filter(function(e){return e&&typeof e.title==='string'&&e.title.trim();}):[];
       reason=voices.length?'nested-audio-options':'missing-url';
       diagnostic['tab'+(index+1)+'AudioCount']=voices.length;
      }
      else if(!tortuga(tab.url,base))reason='unsupported-url';
      else reason='accepted';
      diagnostic['tab'+(index+1)]=reason;
      diagnostic['tab'+(index+1)+'Default']=!!(tab&&tab.tabName===defaultTab);
     });
     debugRecord('locate',diagnostic);
     var audioCount=0;
     for(var n=1;n<=8;n++)audioCount+=diagnostic['tab'+n+'AudioCount']||0;
     if(audioCount){
      var audioError=Error('У player-control не знайдено основний плеєр Tortuga: виявлено озвучень '+audioCount+'; відтворення не підключено');
      audioError.audioNames=[];
      tabs.forEach(function(tab){
       if(!tab||tab.seasons||/трейлер|trailer|тизер|teaser|промо|promo/i.test(tab.tabName||'')||!Array.isArray(tab.episodes))return;
       tab.episodes.forEach(function(ep){if(ep&&typeof ep.title==='string'&&ep.title.trim()){var name=ep.title.trim().slice(0,100);if(audioError.audioNames.indexOf(name)<0)audioError.audioNames.push(name);}});
      });
      throw audioError;
     }
     throw Error('У player-control не знайдено основний плеєр Tortuga [HTML: '+diagnostic.htmlLength+'; controls: '+diagnostic.controls+'; frames: '+diagnostic.frames+'; src: '+diagnostic.framesWithSource+'; tabs: '+diagnostic.tabs+'; candidates: 0]');
    }
    return tortuga(candidates[0].url, base);
   });
  }
  var frames = doc.querySelectorAll('iframe[src],iframe[data-src]');
  for (var i = 0; i < frames.length; i++) {
   var url = tortuga(frames[i].getAttribute('src') || frames[i].getAttribute('data-src'), base);
   if (!url) continue;
   var path = new URL(url).pathname;
   if (/^\/embed\//.test(path) || (frames[i].classList.contains('uas-player') && /^\/(?:usp|usped)\//.test(path))) return Promise.resolve(url);
  }
  throw Error('Основний плеєр Tortuga не знайдено. Метадані embedUrl можуть містити трейлер');
 }
 function metadataFrom(html) {
  var doc=new DOMParser().parseFromString(html,'text/html'),out={};
  function visit(value){
   if(!value||typeof value!=='object')return;
   var types=Array.isArray(value['@type'])?value['@type']:[value['@type']];
   if(types.some(function(type){return type==='Movie'||type==='TVSeries';})){
    out.overview=value.description||'';
    out.genres=value.genre||[];
    out.year=parseInt(value.datePublished||value.dateCreated||'',10)||0;
    out.rating=Number(String(value.aggregateRating&&value.aggregateRating.ratingValue||'').replace(',','.'))||0;
    out.cast=(Array.isArray(value.actor)?value.actor:[]).map(function(actor){return {name:actor.name||'',photo:typeof actor.image==='string'?actor.image:(actor.image&&actor.image.url||'')};});
    if(value.contentRating!=null)out.age_rating=String(value.contentRating);
    return;
   }
   Object.keys(value).forEach(function(key){if(value[key]&&typeof value[key]==='object')visit(value[key]);});
  }
  var scripts=doc.querySelectorAll('script[type="application/ld+json"]');
  for(var i=0;i<scripts.length;i++){try{visit(JSON.parse(scripts[i].textContent));}catch(e){}}
  if(!out.overview){var description=doc.querySelector('.ftext.full-text,meta[name="description"]');if(description)out.overview=description.getAttribute('content')||description.textContent||'';}
  var ageNodes=doc.querySelectorAll('[itemprop="contentRating"],meta[name="contentRating"],meta[property="video:content_rating"],.age-rating,.age-limit,.age_restriction,.age-rating-label,.full-age,.f-age,.full-age-limit,.full-info .age-label,.full-info .age-restriction,.f-poster .age,.full-info .age,.film-info .age,.full-poster .age,.full-info [data-age]');
  for(var ai=0;ai<ageNodes.length;ai++){
   var ageNode=ageNodes[ai];
   if(ageNode.closest&&ageNode.closest('.video-item,.short-item,.th-item,.related,aside,footer'))continue;
   var ageText=ageNode.getAttribute('content')||ageNode.getAttribute('data-age')||ageNode.textContent;
   if(ageText&&ageText.trim()){out.age_rating=ageText.trim();break;}
  }
  if(!out.age_rating){
   var ageRows=doc.querySelectorAll('li,tr,dt,.full-info-item,.fi-item,.film-info-item');
   for(var ar=0;ar<ageRows.length;ar++){
    var rowAge=ageRows[ar];
    if(rowAge.closest&&rowAge.closest('aside,footer,.related,.short-item,.video-item'))continue;
    var ageMatch=/^\s*(?:вікове обмеження|вікові обмеження|віковий ценз|вік|віковий рейтинг|рейтинг MPAA)\s*:?\s*(.{0,15})$/i.exec(rowAge.textContent.trim());
    if(!ageMatch)continue;
    out.age_rating=ageMatch[1]||(rowAge.nextElementSibling&&rowAge.nextElementSibling.textContent.trim());
    if(out.age_rating)break;
   }
  }
  var published=doc.querySelector('meta[itemprop="datePublished"],.full-year,.f-year,[itemprop="datePublished"]');
  var dateText=published&&(published.getAttribute('content')||published.getAttribute('datetime')||published.textContent);
  var yearMatch=String(dateText||'').match(/\b(?:19|20)\d{2}\b/);
  if(!out.year&&yearMatch)out.year=Number(yearMatch[0]);
  var imdb=doc.querySelector('.short-rate-imdb span,.full-rate-imdb span,.f-imdb span,.imdb-rating,[itemprop="ratingValue"]');
  var imdbValue=imdb?Number(String(imdb.getAttribute('content')||imdb.textContent).replace(/^\s*IMDb\s*:?\s*/i,'').replace(',','.').trim()):0;
  if(imdbValue>0&&imdbValue<=10)out.rating=imdbValue;
  if(!out.genres||!out.genres.length){
   var genreNodes=doc.querySelectorAll('[itemprop="genre"],meta[property="video:genre"],.film-genres a,.full-genres a,.f-genres a,.fi-genre a');
   out.genres=Array.prototype.map.call(genreNodes,function(n){
    if(n.closest&&n.closest('nav,header,footer,aside,.related,.video-item'))return '';
    return n.getAttribute('content')||n.textContent.trim();
   }).filter(Boolean);
   if(!out.genres.length){
    var rows=doc.querySelectorAll('li,tr,.f-info,.full-info,.film-info,.fi-item,.full-info-item,.finfo-item,.short-info-item,dt');
    for(var n=0;n<rows.length;n++){
     var row=rows[n],line=row.textContent.replace(/\s+/g,' ').trim();
     if(row.closest&&row.closest('nav,header,footer,aside,.related,.video-item'))continue;
     if(!/^жанр(?:и)?(?:\s|:|$)/i.test(line))continue;
     var value=line.replace(/^жанр(?:и)?\s*:?\s*/i,'');
     if(!value&&row.nextElementSibling)value=row.nextElementSibling.textContent.trim();
     if(value&&value.length<180){out.genres=[value];break;}
    }
   }
   if(!out.genres.length)out.genres=Array.prototype.map.call(doc.querySelectorAll('article a[href*="/genre/"],article a[href*="/genres/"],.full-info a[href*="/genre/"],.film-info a[href*="/genre/"]'),function(n){return n.textContent.trim();}).filter(Boolean);
  }
  // Match actor portraits already present in the film HTML, without fetching person pages.
  var portraits=Object.create(null);
  function personKey(name){return String(name||'').toLowerCase().replace(/\s+/g,' ').trim();}
  Array.prototype.forEach.call(doc.querySelectorAll('img[alt]'),function(img){
   var name=personKey(img.getAttribute('alt'));
   if(!name)return;
   var attrs=['data-src','data-original','data-lazy-src','src'];
   for(var j=0;j<attrs.length;j++){
    var raw=img.getAttribute(attrs[j]);
    if(!raw)continue;
    try{
     var u=new URL(raw,'https://uaserials.com/');
     if(u.protocol==='https:'&&u.hostname==='uaserials.com'&&/^\/media\/person\//.test(u.pathname)){portraits[name]=u.href;break;}
    }catch(e){}
   }
  });
  (out.cast||[]).forEach(function(actor){if(!actor.photo&&portraits[personKey(actor.name)])actor.photo=portraits[personKey(actor.name)];});
  return out;
 }
 function playbackAccessError(status,kind) {
  if(Number(status)===429||kind==='rate-limit')return 'Сервер обмежив частоту запитів';
  if(Number(status)===401||Number(status)===403||kind==='access-error')return 'Сервер відмовив у доступі';
  return '';
 }
 function nativeCatalog(pageUrl) {
  var direct = tortuga(pageUrl, pageUrl),metadata={};
  return (direct ? Promise.resolve(direct) : get(pageUrl).then(function (html) {
   metadata=metadataFrom(html);return locate(html, pageUrl);
  })).then(function (url) { if(url&&url.deferredAudio){url.metadata=metadata;return url;} var responseInfo={};return get(url,responseInfo).then(function(html){
   var raw=typeof html==='string'?html:'', path='unknown', scripts=0, inline=0, titlePresent=false;
   try{var u=new URL(url);if(tortugaPath.test(u.pathname))path=u.pathname;}catch(e){}
   try{var doc=new DOMParser().parseFromString(raw,'text/html');var nodes=doc.querySelectorAll('script');scripts=nodes.length;for(var i=0;i<nodes.length;i++)if(!nodes[i].hasAttribute('src'))inline++;titlePresent=!!doc.title;}catch(e){}
   var diagnostic=playerSummary(responseInfo);
   var details={playerParams:playerQueryFlags(url),length:raw.length,responseType:typeof html,titlePresent:titlePresent,scripts:scripts,inlineScripts:inline,core:raw.indexOf('TortugaCore')>=0,constructor:raw.indexOf('new TortugaCore(')>=0,possibleBlock:/access denied|too many requests|network ban|captcha|доступ заборонено/i.test(raw)};
   Object.keys(details).forEach(function(key){diagnostic[key]=details[key];});
   if(raw.length<512&&!diagnostic.constructor){
    var short=raw.trim(), plain=short;
    try{plain=new DOMParser().parseFromString(short,'text/html').body.textContent.trim();}catch(e){}
    // Keep only recognized error vocabulary; never persist arbitrary server text.
    var words=plain.match(/[A-Za-z]+|[0-9]+|[А-Яа-яІіЇїЄєҐґ]+|[^\s]/g)||[];
    var allowed=/^(?:access|denied|forbidden|unauthorized|unauthorised|not|allowed|permission|invalid|token|expired|error|failed|unavailable|service|too|many|requests|rate|limit|found|request|bad|blocked|domain|origin|referrer|referer|missing|required|wrong|host|http|status|code|доступ|заборонено|помилка|403|401|404|429|400|500|503|[.!:,-])$/i;
    diagnostic.safeMessage=words.slice(0,40).map(function(w){return allowed.test(w)?w:'[redacted]';}).join(' ')||'[empty]';
    diagnostic.bodyCode=denial(plain)||undefined;
    diagnostic.messageKind=diagnostic.bodyCode===429?'rate-limit':diagnostic.bodyCode?'access-error':/forbidden|unauthori[sz]ed|access denied|not allowed|invalid token|expired|permission|доступ заборонено/i.test(plain)?'access-error':/not found|404/i.test(plain)?'not-found':/too many requests|429|rate limit/i.test(plain)?'rate-limit':/error|failed|unavailable/i.test(plain)?'error':plain?'other-text':'empty';
    diagnostic.shortResponse=!short?'empty':/^(?:\s*<)/.test(short)?'markup':/^(?:\{|\[)/.test(short)?'json':/forbidden|unauthori[sz]ed|access denied|not allowed|invalid token|expired|permission/i.test(short)?'access-error':/not found|404/i.test(short)?'not-found':/too many requests|429|rate limit/i.test(short)?'rate-limit':/error|failed|unavailable/i.test(short)?'error':'other-text';
   }
   if(typeof console!=='undefined'&&console.log)console.log('[UA Search 1.5.68] Tortuga diagnostic',JSON.stringify(diagnostic));
   diagnostic.elapsedMs=responseInfo.elapsedMs||0;diagnostic.rawType=responseInfo.rawType||'unknown';
   var accessError=playbackAccessError(responseInfo.status,diagnostic.messageKind);
   if(accessError){
    diagnostic.parseOutcome='skipped-access-error';
    diagnostic.possibleBlock=true;
    debugRecord('response',diagnostic);
    var refusal=Error(accessError+(diagnostic.bodyCode?' (код у тексті: '+diagnostic.bodyCode+')':''));
    if(diagnostic.bodyCode)refusal.bodyCode=diagnostic.bodyCode;
    throw refusal;
   }
   try{var data=parse(html);diagnostic.parseOutcome='success';debugRecord('response',diagnostic);data.metadata=metadata;return data;}catch(error){diagnostic.parseOutcome='failed';debugRecord('response',diagnostic);error.message+=' [HTML: '+diagnostic.length+'; '+path+'; core: '+diagnostic.core+'; scripts: '+scripts+'; block: '+diagnostic.possibleBlock+'; response: '+(diagnostic.shortResponse||'normal')+'; message: '+(diagnostic.messageKind||'n/a')+'; HTTP: '+diagnostic.httpStatus+'; type: '+diagnostic.contentType+']';throw error;}
  }); }).catch(function(error){error.metadata=metadata;throw error;});
 }
 function open(item, onBack) {
  var closed = false, openedCatalog=null;
  function back() { closed = true; if (onBack) onBack(); }
  function fail(error) { if (!closed) { Lampa.Noty.show('UASerials: ' + error.message); back(); } }
  function show(title, items, action, previous) {
   Lampa.Select.show({title: title, items: items, onBack: previous || back, onSelect: function (row) {
    Lampa.Select.hide(); action(row);
   }});
  }
  function play(episode, voice) {
   currentCatalog(item.url,openedCatalog).then(function (fresh) {
    if (closed) return;
    openedCatalog=fresh;
    var current = fresh.episodes.filter(function (e) {
     return e.id === episode.id && e.season === episode.season;
    })[0];
    var stream = current && current.voices.filter(function (v) { return v.name === voice.name; })[0];
    if (!stream) throw Error('Серія або озвучення більше не доступні');
    var entry = {title: (item.title || item.name || 'UASerials') + (serial(item,fresh) ? ' · Сезон ' + current.season + ' · ' + current.title : ''),
     url: stream.url, hls_type: 'hlsjs', subtitles: stream.subtitles};
    Lampa.Player.play(entry);
    Lampa.Player.playlist([entry]);
   }).catch(fail);
  }
  Lampa.Noty.show('Завантажую каталог Tortuga…');
  return catalog(item.url).then(function (data) {
   if (closed) return;
   openedCatalog=data;
   var seasons = [];
   data.episodes.forEach(function (e) { if (seasons.indexOf(e.season) < 0) seasons.push(e.season); });
   function seasonMenu() {
    show(item.title || item.name || 'UASerials', seasons.map(function (s) {
     return {title: 'Сезон ' + s, value: s};
    }), function (row) { episodeMenu(row.value); });
   }
   function episodeMenu(season) {
    show('Сезон ' + season, data.episodes.filter(function (e) { return e.season === season; }).map(function (e) {
     return {title: e.title, value: e};
    }), function (row) {
     var e = row.value;
     if (e.voices.length === 1) return play(e, e.voices[0]);
     show('Озвучення · ' + e.title, e.voices.map(function (v) { return {title: v.name, value: v}; }),
      function (v) { play(e, v.value); }, function () { episodeMenu(season); });
    }, seasonMenu);
   }
   if (!serial(item, data)) {
    var movie = data.episodes[0];
    if (movie.voices.length === 1) return play(movie, movie.voices[0]);
    return show('Озвучення', movie.voices.map(function (v) { return {title: v.name, value: v}; }), function (v) { play(movie, v.value); });
   }
   seasonMenu();
  }).catch(fail);
 }
 function jsonAfter(html, marker) {
  var at=html.indexOf(marker);if(at<0)throw Error('Дані плеєра не знайдено');
  var start=html.indexOf('{',at+marker.length),depth=0,quoted=false,escaped=false;
  for(var i=start;i>=0&&i<html.length;i++){
   var c=html.charAt(i);
   if(quoted){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;}
   else if(c==='"')quoted=true;else if(c==='{')depth++;else if(c==='}'&&--depth===0)return JSON.parse(html.slice(start,i+1));
  }
  throw Error('Некоректні дані плеєра');
 }
 function safeEmbed(raw,base){
  try{var u=new URL(raw,base);return u.protocol==='https:'&&/^(?:[a-z0-9-]+\.)?(?:ashdi\.(?:vip|biz|club)|zetvideo\.net|uacdn\.online|tortuga\.tw)$/i.test(u.hostname)?u.href:'';}catch(e){return '';}
 }
 function embedCatalog(tabs,base){
  var episodes=[],index={};
  function add(url,season,episode,voice,serial){
   url=safeEmbed(url,base);if(!url)return;
   var key=season+'-'+episode,entry=index[key];
   if(!entry){entry={id:key,season:String(season),number:String(episode),title:serial?'Серія '+episode:'Фільм',voices:[]};index[key]=entry;episodes.push(entry);}
   entry.voices.push({name:voice,url:'',embed:url,subtitles:[]});
  }
  var isSeries=false;
  Object.keys(tabs).forEach(function(tab){
   if(/trailer|трейлер|тизер|youtube/i.test(tab))return;
   var value=tabs[tab];
   if(typeof value==='string'){add(value,1,1,'Оригінал',false);return;}
   if(!value||typeof value!=='object')return;
   Object.keys(value).forEach(function(season){
    var rows=value[season],sn=parseInt(season,10)||1;
    if(!rows||typeof rows!=='object')return;
    Object.keys(rows).forEach(function(ep){
     if(typeof rows[ep]!=='string')return;
     isSeries=true;add(rows[ep],sn,parseInt(ep,10)||1,tab==='Player1'?'Цікава ідея':tab,true);
    });
   });
  });
  if(!episodes.length)throw Error('Доступних відео не знайдено');
  episodes.sort(function(a,b){return Number(a.season)-Number(b.season)||Number(a.number)-Number(b.number);});
  return {episodes:episodes,isSeries:isSeries};
 }
 function playerLiteral(html){
  var m=/\bfile\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/.exec(html);
  if(!m)throw Error('Потік Ashdi не знайдено');
  if(m[1].charAt(0)==='"')return JSON.parse(m[1]);
  return m[1].slice(1,-1).replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\\/'"nrt])/g,function(all,code){
   if(code.charAt(0)==='u'||code.charAt(0)==='x')return String.fromCharCode(parseInt(code.slice(1),16));
   return code==='n'?'\n':code==='r'?'\r':code==='t'?'\t':code;
  });
 }
 function ashdiData(html){
  var file=playerLiteral(html),tree;
  try{tree=JSON.parse(file);}catch(e){tree=[{title:'Фільм',file:file}];}
  if(!Array.isArray(tree))throw Error('Невідомий каталог Ashdi');
  return parse('new TortugaCore({file:'+JSON.stringify(JSON.stringify(tree))+'})');
 }
 function uacdnCatalog(html,url){
  var payload=jsonAfter(html,'window.__PLAYER_PAYLOAD__ ='),episodes=[];
  var voices=Array.isArray(payload.translations)&&payload.translations.length?payload.translations:[{id:payload.translate,title:payload.translateTitle||'Оригінал'}];
  var seasons=payload.is_serial?payload.seasons_episodes:{'1':[1]};
  Object.keys(seasons||{}).forEach(function(season){
   (seasons[season]||[]).filter(function(ep){return Number(ep)>0;}).forEach(function(ep){
    episodes.push({id:season+'-'+ep,season:String(season),number:String(ep),title:payload.is_serial?'Серія '+ep:'Фільм',voices:voices.map(function(voice){
     var u=new URL(url);u.searchParams.set('translation',voice.id);if(payload.is_serial){u.searchParams.set('season',season);u.searchParams.set('episode',ep);}
     return {name:voice.title||'Оригінал',url:'',embed:u.href,subtitles:[],blocked:payload.captcha_required?'Цей плеєр UAFIX потребує CAPTCHA на сайті. Перегляд у Lampa поки недоступний.':''};
    })});
   });
  });
  if(!episodes.length)throw Error('UACDN не повернув каталог серій');
  return {episodes:episodes,isSeries:!!payload.is_serial};
 }
 function uafixCatalog(pageUrl,html){
  var match=/data-up-id=["'](\d+)["']/.exec(html);if(!match)throw Error('Плеєр UAFIX не знайдено');
  var api='https://uafix.cc/index.php?controller=ajax&mod=uafix_playback&id='+match[1];
  return get(api).then(function(raw){
   var config=JSON.parse(raw),sources=(config.sources||[]).filter(function(s){return s.key==='ashdi'||s.key==='uacdn';});
   sources.sort(function(a,b){return Number(b.key==='ashdi')-Number(a.key==='ashdi');});
   if(!sources.length)throw Error('Провайдери цього відео поки не підтримуються');
   var source=sources[0],url=safeEmbed(source.url,pageUrl);if(!url)throw Error('Непідтримувана адреса плеєра');
   return get(url).then(function(player){
    var data=source.key==='uacdn'?uacdnCatalog(player,url):ashdiData(player);
    var pageInfo=metadataFrom(html);data.metadata={overview:pageInfo.overview,genres:pageInfo.genres,age_rating:pageInfo.age_rating,year:Number(config.card.year)||0,rating:Number(config.card.imdb)||0};return data;
   });
  });
 }
 function uaflixPlayers(html,base){
  var doc=new DOMParser().parseFromString(html,'text/html'),nodes=doc.querySelectorAll('#fplayer iframe[src],.fplayer iframe[src]'),urls=[];
  for(var i=0;i<nodes.length;i++){var url=safeEmbed(nodes[i].getAttribute('src'),base);if(url&&urls.indexOf(url)<0)urls.push(url);}
  if(!urls.length)throw Error('Плеєр UAFLIX не знайдено');
  return urls;
 }
 function flixReleaseYear(doc,description){
  var label=/(?:^|[\s;|])(?:рік\s+(?:виходу|випуску|виробництва)|рік(?=\s*:))\s*[:–-]?\s*((?:19|20)\d{2})\b/i;
  var rows=doc.querySelectorAll('li, tr, .f-info, .full-info, .film-info, [itemprop="description"]');
  for(var i=0;i<rows.length;i++){
   var line=String(rows[i].textContent||'').trim();
   if(line.length>500)continue;
   var match=line.match(label);
   if(match)return Number(match[1]);
  }
  var explicit=String(description||'').match(label);
  if(explicit)return Number(explicit[1]);
  var heading=String(doc.title||'').match(/\(((?:19|20)\d{2})(?:\s*[-–—]\s*(?:\d{4})?)?\)/);
  return heading?Number(heading[1]):0;
 }
 function flixPlot(doc,description){
  function clean(raw){
   var text=String(raw||'').replace(/\s+/g,' ').trim();
   return text.replace(/^(?:дивитися|дивитись|переглянути|смотреть)\s+[^.!?]*?(?:онлайн|безкоштовно|українською)[^!?]*?(?:[.!?](?:\s|$)|$)/i,'')
     .replace(/\s*(?:дивитися|дивитись|переглянути|смотреть)\s+[^!?]*онлайн.*$/i,'').trim();
  }
  var nodes=doc.querySelectorAll('.full-text, .full-story, .fullstory, .ftext, .film-description, .movie-description, .video-description, .vi-desc, .full-desc, .f-desc, [itemprop="description"]:not(meta), [id^="news-id-"]');
  for(var i=0;i<nodes.length;i++){
   var node=nodes[i];
   if(node.closest&&node.closest('.video-item, .related, .comments, aside'))continue;
   var paragraphs=node.querySelectorAll('p'),parts=[];
   for(var j=0;j<paragraphs.length;j++)parts.push(clean(paragraphs[j].textContent));
   var plot=parts.join(' ').trim()||clean(node.textContent);
   if(plot.length>=45&&/[а-яіїєґ]/i.test(plot))return plot;
  }
  return clean(description);
 }
 function flixPremiere(doc){
  // Only a dated announcement with no embedded player qualifies.
  if(!doc.body||doc.querySelector('#fplayer iframe,.fplayer iframe,video[src]'))return '';
  var text=String(doc.body.textContent||'').replace(/\s+/g,' ');
  var match=text.match(/прем[’'ʼ`]?єра\s*[:–—-]\s*((?:\d{1,2}\s+)?(?:січень|січня|лютий|лютого|березень|березня|квітень|квітня|травень|травня|червень|червня|липень|липня|серпень|серпня|вересень|вересня|жовтень|жовтня|листопад|листопада|грудень|грудня)\s+20\d{2}|\d{1,2}\.\d{1,2}\.20\d{2}|20\d{2})\b/i);
  if(!match)return '';
  var year=Number(match[1].slice(-4));
  if(year<new Date().getFullYear())return '';
  if(!/рекомендуємо не чекати і переглянути інше кіно/i.test(text)&&!Array.prototype.some.call(doc.querySelectorAll('button,#fplayer,.fplayer'),function(node){
   var label=String(node.textContent||'').replace(/\s+/g,' ');
   return /прем[’'ʼ`]?єра/i.test(label)&&label.indexOf(match[1])!==-1;
  }))return '';
  return match[1];
 }
 function uaflixCatalog(pageUrl,html){
  var doc=new DOMParser().parseFromString(html,'text/html'),links=doc.querySelectorAll('a[href]'),episodes=[],seen={};
  for(var i=0;i<links.length;i++){
   var url;try{url=new URL(links[i].getAttribute('href'),pageUrl);}catch(e){continue;}
   var match=/\/season-(\d+)-episode-(\d+)\//.exec(url.pathname);
   if(!match||url.origin!==new URL(pageUrl).origin||seen[url.href])continue;
   if(url.pathname.split('/season-')[0]!==new URL(pageUrl).pathname.replace(/\/$/,''))continue;
   seen[url.href]=true;
   var image=links[i].querySelector('img'),poster=image&&(image.getAttribute('data-src')||image.getAttribute('src'));
   episodes.push({id:match[1]+'-'+match[2],season:String(Number(match[1])),number:String(Number(match[2])),title:'Серія '+Number(match[2]),poster:poster?new URL(poster,pageUrl).href:'',voices:[{name:'UAFLIX',url:'',page:url.href,subtitles:[]}]});
  }
  var info=metadataFrom(html);
  info.year=flixReleaseYear(doc,info.overview)||info.year;
  info.overview=flixPlot(doc,info.overview);
  if(episodes.length){episodes.sort(function(a,b){return Number(a.season)-Number(b.season)||Number(a.number)-Number(b.number);});return {episodes:episodes,isSeries:true,metadata:info};}
  var players;
  try{players=uaflixPlayers(html,pageUrl);}catch(error){
   error.metadata=info;
   if(error.message==='Плеєр UAFLIX не знайдено')error.premiere=flixPremiere(doc);
   throw error;
  }
  return {episodes:[{id:'1-1',season:'1',number:'1',title:'Фільм',voices:[{name:'UAFLIX',url:'',embed:players[0],fallbacks:players.slice(1),subtitles:[]}]}],isSeries:false,metadata:info};
 }
 function resolveUaflixPage(stream){
  return get(stream.page).then(function(html){var urls=uaflixPlayers(html,stream.page);stream.embed=urls[0];stream.fallbacks=urls.slice(1);delete stream.page;return resolveEmbed(stream);});
 }
 // Share only pending work. The open card owns the parsed data.
 var pendingCatalogs=Object.create(null);
 var catalogLifetime=60000;
 function catalog(pageUrl){
  if(pendingCatalogs[pageUrl])return pendingCatalogs[pageUrl];
  var pending=Promise.resolve().then(function(){return loadCatalog(pageUrl);}).then(function(data){
   delete pendingCatalogs[pageUrl];
   Object.defineProperty(data,'_source',{value:pageUrl});
   Object.defineProperty(data,'_loadedAt',{value:Date.now()});
   return data;
  },function(error){
   delete pendingCatalogs[pageUrl];
   throw error;
  });
  pendingCatalogs[pageUrl]=pending;
  return pending;
 }
 function currentCatalog(pageUrl,loaded){
  if(loaded&&(!loaded._source||loaded._source===pageUrl)){
   var age=Date.now()-loaded._loadedAt;
   if(loaded.deferredAudio||(age>=0&&age<catalogLifetime))return Promise.resolve(loaded);
  }
  return catalog(pageUrl);
 }
 function loadCatalog(pageUrl){
  var host=new URL(pageUrl).hostname;
  if(/^(?:www\.)?uafix\.net$/i.test(host))return get(pageUrl).then(function(html){return uaflixCatalog(pageUrl,html);});
  if(/^(?:www\.)?cikava-ideya\.top$/i.test(host))return get(pageUrl).then(function(html){var data=embedCatalog(jsonAfter(html,'switches ='),pageUrl);data.metadata=metadataFrom(html);return data;});
  if(/^(?:www\.)?uafix\.cc$/i.test(host))return get(pageUrl).then(function(html){return uafixCatalog(pageUrl,html);});
  return nativeCatalog(pageUrl);
 }
 function resolveEmbed(stream){
  if(stream.blocked)return Promise.reject(Error(stream.blocked));
  if(stream.page)return resolveUaflixPage(stream);
  if(!stream.embed)return Promise.resolve(stream);
  return get(stream.embed).then(function(html){
   if(/uacdn\.online/.test(new URL(stream.embed).hostname)){
    var payload=jsonAfter(html,'window.__PLAYER_PAYLOAD__ =');
    if(payload.captcha_required)throw Error('Цей плеєр потребує CAPTCHA на сайті UAFIX');
    throw Error('Прямий потік UACDN поки не підтримується');
   }
   var data=ashdiData(html),episode=data.episodes[0];
   if(data.isSeries)episode=data.episodes.filter(function(e){return e.season===stream.episode.season&&e.number===stream.episode.number;})[0];
   if(!episode)throw Error('Серію не знайдено в плеєрі');
   var voice=episode.voices.filter(function(v){return v.name===stream.voice;})[0]||episode.voices[0];
   return {url:voice.url,data:{subs:voice.subtitles},voice:voice.name,episode:stream.episode};
  }).catch(function(error){
   if(denial(error))throw error;
   if(!stream.fallbacks||!stream.fallbacks.length)throw error;
   stream.embed=stream.fallbacks.shift();return resolveEmbed(stream);
  });
 }
 function serial(item, data) {
  if (item.media_type === 'movie') return false;
  if (item.media_type === 'tv') return true;
  return !!data.isSeries;
 }
 function choose(data, season, episode, voice) {
  var entry = data.episodes.filter(function (e) {
   return String(e.season) === String(season) && String(e.number) === String(episode);
  })[0];
  if (!entry) throw Error('Серія більше не доступна');
  var track = voice ? entry.voices.filter(function (v) { return v.name === voice; })[0] : entry.voices[0];
  if (!track) throw Error('Озвучення більше не доступне');
  return {url: track.url || track.embed || track.page, page:track.page, embed:track.embed, fallbacks:track.fallbacks?track.fallbacks.slice():[], blocked:track.blocked, data: {subs: track.subtitles}, voice: track.name, episode: entry};
 }
 function resolve(item, season, episode, voice, loaded, onCatalog) {
  return currentCatalog(item.url,loaded).then(function (data) {
   if(onCatalog&&data!==loaded&&onCatalog(data)===false)return null;
   if (!serial(item, data)) {
    season = data.episodes[0].season;
    episode = data.episodes[0].number;
   }
   var chosen=choose(data, season, episode, voice);
   if(data.deferredAudio)return nativeCatalog(chosen.page).then(function(fresh){if(fresh.deferredAudio||!fresh.episodes.length)throw Error('Відеопотік не отримано');var ep=fresh.episodes[0];return resolveEmbed(choose(fresh,ep.season,ep.number,'')).then(function(result){result.voice=chosen.voice;return result;});});
   return resolveEmbed(chosen);
  });
 }
 root.UASerialsTortuga = {denial:denial,accessFailure:accessFailure,debugRecord:debugRecord,decode: decode, parse: parse, catalog: catalog, open: open, serial: serial, choose: choose, resolve: resolve, info:function(url){return get(url).then(metadataFrom);}, embedCatalog:embedCatalog, ashdiData:ashdiData, uacdnCatalog:uacdnCatalog};
 if (typeof module !== 'undefined' && module.exports) module.exports = root.UASerialsTortuga;
})(typeof window !== 'undefined' ? window : globalThis);


(function () {
'use strict';

if (window.UA_SEARCH_1312) return;
window.UA_SEARCH_1312 = true;

var API = 'https://uakino.eu';
var API_FALLBACK = 'https://uakino.best';
var COMPONENT = 'ua_search_1312';
var LIMIT = 60;
var MAX_PAGES = 30;

var UA_KINO_ENABLED = false;
function availableItem(it){
 return UA_KINO_ENABLED || !!(it && it.external_source && !/^ua\s*kino/i.test(it.external_source));
}
var CATS = [
 ['new','Новинки'],
 ['films','Фільми'],
 ['series','Серіали'],
 ['multserialy','Мультсеріали'],
 ['cartoons','Мультфільми'],
 ['dorama','Дорами'],
 ['anime','Аніме'],
 ['4k','4K'],
 ['top','Найкраще']
];

var DEBUG = true;

function log() {
 if(DEBUG && window.console) {
  var a = Array.prototype.slice.call(arguments);
  a.unshift('[UA Search 1.5.68]');
  console.log.apply(console,a);
 }
}

function note(s) {
 try { Lampa.Noty.show(s); }
 catch(e) { log(s); }
}

function enc(s) {
 return encodeURIComponent(s == null ? '' : String(s));
}

function norm(s) {
 return String(s || '').toLowerCase()
  .replace(/[^a-zа-яіїєґ0-9]+/gi,' ')
  .trim();
}

function http(url,json) {
 return new Promise(function(resolve,reject) {
  var x = new XMLHttpRequest();

  x.open('GET',url,true);
  x.timeout = 20000;

  x.onload = function() {
   if(x.status < 200 || x.status >= 300) {
    reject(window.UASerialsTortuga.denial(x.status)?window.UASerialsTortuga.accessFailure(x.status):Error('HTTP '+x.status));
    return;
   }

   try {
    resolve(json ? JSON.parse(x.responseText) : x.responseText);
   } catch(e) {
    reject(e);
   }
  };

  x.onerror = function() {
   reject(Error('Помилка мережі / CORS'));
  };

  x.ontimeout = function() {
   reject(Error('Таймаут'));
  };

  x.send();
 });
}

function uaNative(url){
 return new Promise(function(resolve,reject){
  var done=false,timer=setTimeout(function(){finish(Error('native timeout'));},15000);
  function finish(err,data){if(done)return;done=true;clearTimeout(timer);if(err)reject(err);else resolve(data);}
  try{
   var req=new Lampa.Reguest();
   req.native(url,function(raw){try{var code=window.UASerialsTortuga.denial(raw);if(code)return finish(window.UASerialsTortuga.accessFailure(code));var data=typeof raw==='string'?JSON.parse(raw):raw;if(!data||typeof data!=='object')throw Error('Invalid JSON');finish(null,data);}catch(e){finish(e);}},function(e){var code=window.UASerialsTortuga.denial(e);if(code)return finish(window.UASerialsTortuga.accessFailure(code));finish(Error('native HTTP '+String(e&& (e.status||e.message)||'network error')));},false,{dataType:'text'});
  }catch(e){finish(e);}
 });
}
function uaRequest(url){
 return http(url,true).catch(function(err){
  if(window.UASerialsTortuga.denial(err))throw err;
  return uaNative(url).catch(function(nativeError){if(window.UASerialsTortuga.denial(nativeError))throw nativeError;throw Error(url.split('/hls/')[0]+': '+err.message+'; '+nativeError.message);});
 });
}
function request(path) {
 if(!UA_KINO_ENABLED)return Promise.reject(Error('UA Kino тимчасово вимкнено'));
 var primary = API;
 var backup = primary === API_FALLBACK ? 'https://uakino.eu' : API_FALLBACK;
 return uaRequest(primary+path).catch(function(firstError) {
  if(window.UASerialsTortuga.denial(firstError))throw firstError;
  return uaRequest(backup+path).then(function(data) {
   API = backup;
   return data;
  }).catch(function(secondError) { if(window.UASerialsTortuga.denial(secondError))throw secondError;throw Error(firstError.message+' | '+secondError.message); });
 });
}

// Local only. Use the UA Serials title ID, never the player URL or its parameters.
var hiddenKey='uas_hidden_403_v1', hiddenRevision=0;
var hiddenTitles=(function(){
 try{
  var ids=JSON.parse(localStorage.getItem(hiddenKey)||'null');
  if(Array.isArray(ids))return ids.filter(function(id){return typeof id==='string'&&/^\d+$/.test(id);});
 }catch(ignore){}
 // Initial exclusion. An explicit reset persists an empty list.
 return ['7089'];
})();
function uaTitleId(it){
 if(!it||it.media_type==='person'||!it.url)return '';
 try{
  var u=new URL(it.url);
  if(!/^(?:www\.)?uaserials\.com$/i.test(u.hostname))return '';
  var m=u.pathname.match(/\/(\d+)(?:-|\.html(?:\/)?$)/);
  return m?m[1]:'';
 }catch(ignore){return '';}
}
function visibleTitle(it){return hiddenTitles.indexOf(uaTitleId(it))<0;}
function saveHiddenTitles(){
 hiddenRevision++;
 try{localStorage.setItem(hiddenKey,JSON.stringify(hiddenTitles));return true;}
 catch(ignore){return false;}
}
function hideDeniedTitle(it,error){
 if(!error||(Number(error.status)!==403&&Number(error.bodyCode)!==403))return false;
 var id=uaTitleId(it);
 if(!id)return false;
 if(hiddenTitles.indexOf(id)<0){
  hiddenTitles.push(id);
  var saved=saveHiddenTitles();
  note('UA Serials · 403. '+(saved?'Запис приховано':'Запис приховано до перезапуску'));
 }
 return true;
}
function list(cat,page,options) {
 if(cat==='watch_later')return Promise.resolve(page===1?laterItems():[]);
 if(cat.indexOf('watch_')===0){if(page>1)return Promise.resolve([]);var all=watchRead(),seen={};return Promise.resolve(Object.keys(all).map(function(k){return all[k];}).sort(function(a,b){return b.updated-a.updated;}).filter(function(r){return availableItem(r.item)&&visibleTitle(r.item)&&(cat==='watch_all'||(cat==='watch_done'?r.done:!r.done));}).filter(function(r){var k=watchKey(r.item,0,0);if(seen[k])return false;seen[k]=true;return true;}).map(function(r){return r.item;}));}
 if(cat.indexOf('ext_')===0)return externalList(cat,page,options);
 return request(
  '/hls/api/lampa/list?cat='+enc(cat)+
  '&page='+page+'&limit='+LIMIT
 ).then(function(d) {
  if(!d || !Array.isArray(d.results)) throw Error('UA Kino: невідомий формат каталогу');
  return d.results;
 });
}

function absolute(url,base) {
 if(!url) return '';

 try {
  return new URL(url,base || API+'/').href;
 } catch(e) {
  if(/^https?:/i.test(url)) return url;
  return API+(url.charAt(0)==='/'?'':'/')+url;
 }
}

function posterUrl(it) {
 var p = it.poster || it.poster_path || it.img || '';

 if(!p) return '';
 if(/^https?:/i.test(p)) return p;

 if(p.indexOf('/t/p/')===0)
  return 'https://image.tmdb.org'+p;

 if(p.charAt(0)==='/') return API+p;

 return 'https://image.tmdb.org/t/p/w342/'+p;
}

function yearOf(it) {
 return Number(
  it.year ||
  String(it.release_date || it.first_air_date || '')
   .slice(0,4)
 ) || 0;
}

function ratingOf(it) {
 return Number(it.rating || it.vote_average) || 0;
}

function titleOf(it) {
 return it.title || it.name || 'Без назви';
}

function itemKey(it) {
 return String(
  it.uakino_id || it.id || it.url ||
  it.title || it.name || ''
 );
}

var UA_GENRES=[
 ['action','Бойовик',['бойовик','action','екшн']],
 ['adventure','Пригоди',['пригоди','adventure']],
 ['animation','Анімація',['мультфільм','анімація','animation','animated']],
 ['comedy','Комедія',['комедія','comedy']],
 ['crime','Кримінал',['кримінал','crime']],
 ['documentary','Документальний',['документальний','documentary']],
 ['drama','Драма',['драма','drama']],
 ['family','Сімейний',['сімейний','family']],
 ['fantasy','Фентезі',['фентезі','fantasy']],
 ['history','Історичний',['історичний','history']],
 ['horror','Жахи',['жахи','horror']],
 ['music','Музичний',['музичний','music','musical']],
 ['mystery','Детектив',['детектив','mystery']],
 ['romance','Мелодрама',['мелодрама','романтика','romance','romantic']],
 ['sciencefiction','Фантастика',['фантастика','science fiction','sci-fi','sci fi']],
 ['thriller','Трилер',['трилер','thriller']],
 ['war','Військовий',['військовий','воєнний','war']],
 ['western','Вестерн',['вестерн','western']]
];
var UA_GENRE_IDS={'28':'action','12':'adventure','16':'animation','35':'comedy','80':'crime','99':'documentary','18':'drama','10751':'family','14':'fantasy','36':'history','27':'horror','10402':'music','9648':'mystery','10749':'romance','878':'sciencefiction','53':'thriller','10752':'war','37':'western'};
function genresOf(it){
 var raw=[it.genres,it.genre,it.genre_names,it.genre_name,it.categories,it.genre_ids];
 var found={};
 function visit(v){
  if(v===null||v===undefined)return;
  if(Array.isArray(v)){v.forEach(visit);return;}
  if(typeof v==='object'){visit(v.name||v.title||v.id||v.slug);return;}
  var parts=String(v).split(/[,;|/]/);
  parts.forEach(function(part){
   var val=part.trim().toLowerCase();
   if(UA_GENRE_IDS[val]){found[UA_GENRE_IDS[val]]=true;return;}
   UA_GENRES.forEach(function(g){if(g[2].some(function(alias){return val===alias||val.indexOf(alias+' ')===0;}))found[g[0]]=true;});
  });
 }
 raw.forEach(visit);
 return Object.keys(found);
}
function detailGenres(it){
 var labels=[];
 function add(value){
  if(!value)return;
  if(Array.isArray(value)){value.forEach(add);return;}
  if(typeof value==='object'){add(value.name||value.title||value.id);return;}
  String(value).split(/[,;|/·]/).forEach(function(part){
   var text=part.trim().replace(/^жанри?\s*:\s*/i,'');
   if(!text||text.length>40)return;
   var keys=genresOf({genres:text});
   var match=UA_GENRES.filter(function(g){return g[0]===keys[0];})[0];
   var label=match?match[1]:/^[а-яіїєґ'’ -]+$/i.test(text)?text.charAt(0).toUpperCase()+text.slice(1):'';
   if(label&&labels.indexOf(label)<0)labels.push(label);
  });
 }
 add(it.genres);add(it.genre);add(it.genre_names);
 if(!labels.length)add(it.genre_ids);
 return labels.join(' · ');
}
function ageLimitOf(it) {
 if(!it)return '';
 var values=[it.age_limit,it.age_rating,it.age_restriction,it.ageRating,it.ageLimit,it.content_rating,it.contentRating,it.certification,it.mpaa,it.adult_rating];
 for(var i=0;i<values.length;i++){
  var value=values[i];
  if(value===null||value===undefined||value==='')continue;
  var raw=String(value).trim().replace(/^(?:вікове обмеження|віковий ценз|вікова категорія|вік|age rating|age)\s*:?\s*/i,'');
  raw=raw.replace(/\s*\((?:Україна|США|UA|US|USA)\)\s*$/i,'').replace(/^PG[ -]?13$/i,'PG-13');
  var match=raw.match(/^(?:від\s+)?(0|[1-9]|1[0-9]|2[01])\s*(?:\+|років|роки)?$/i);
  if(match)return match[1]+'+';
  if(/^(?:G|TV-G|TV-Y|TV-Y7|TV-Y7-FV|PG|TV-PG|PG-13|TV-14|R|NC-17|TV-MA)$/i.test(raw))return raw.toUpperCase();
 }
 return '';
}

// Display estimates only. Preserve source certifications and cached values.
function displayAge(it){
 var raw=ageLimitOf(it)||ageLimitOf({age_rating:it.uaTmdbAge});
 var ages={'G':'0+','TV-G':'0+','TV-Y':'0+','TV-Y7':'7+','TV-Y7-FV':'7+',
  'PG':'10+','TV-PG':'10+','PG-13':'13+','TV-14':'14+','R':'17+','TV-MA':'17+','NC-17':'18+'};
 return ages[raw]||raw;
}

function metadata(it) {
 var p = [];

 if(yearOf(it)) p.push(String(yearOf(it)));
 if(ratingOf(it))
  p.push('★ '+ratingOf(it).toFixed(1));

 return p.join(' · ');
}

// Keep the whole master playlist so the player can switch variants and audio.
function defaultStreamUrl(candidates){
 var first='';
 for(var i=0;i<candidates.length;i++){
  var entry=candidates[i],url=entry&&entry.url;
  if(!url)continue;
  if(!first)first=url;
  if(entry.adaptive===true||/^(auto|adaptive)$/i.test(entry.quality||'')||
     /\/(?:master|adaptive|auto)\.(?:m3u8|mpd)(?:[?#]|$)/i.test(url))return url;
 }
 return first;
}

function episodeNumber(v) {
 var n=Number(v);
 return isFinite(n)&&n>0?Math.floor(n):0;
}
function seasonList(data) {
 var root=data||{},raw=root.episodes||(root.data&&root.data.episodes);
 if(Array.isArray(raw)&&raw.length){
  var groups={};
  raw.forEach(function(e){
   if(!e||typeof e!=='object')return;
   var sn=episodeNumber(e.season||e.season_number);
   var en=episodeNumber(e.episode||e.episode_number);
   if(!sn||!en)return;
   if(!groups[sn])groups[sn]={number:sn,episodes:[]};
   var entry=groups[sn].episodes.filter(function(x){return x.number===en;})[0];
   if(!entry){entry={number:en,raw:e,voices:[]};groups[sn].episodes.push(entry);}
   var voice=String(e.voice||'').trim();
   if(voice&&entry.voices.indexOf(voice)<0)entry.voices.push(voice);
  });
  return Object.keys(groups).map(function(k){
   groups[k].episodes.sort(function(a,b){return a.number-b.number;});
   return groups[k];
  }).sort(function(a,b){return a.number-b.number;});
 }
 var seasons=root.seasons||root.serial_seasons||root.tv_seasons||[];
 if(!Array.isArray(seasons))return [];
 return seasons.map(function(v,i){
  var sn=episodeNumber(v.season_number||v.season||v.number)||i+1;
  var eps=Array.isArray(v.episodes)?v.episodes:[];
  return {number:sn,episodes:eps.map(function(e,j){return {number:episodeNumber(e.episode||e.number)||j+1,raw:e,voices:e.voice?[String(e.voice)]:[]};})};
 });
}
function resolveStream(it,season,episode,voice) {
 var id=it.uakino_id||it.id;
 if(!id)return Promise.reject(Error('Відсутній UAKino ID'));
 var path='/hls/api/play?movie='+enc(id)+'&s=lp'+Date.now();
 if(season)path+='&season='+enc(season);
 if(episode)path+='&episode='+enc(episode);
 if(voice)path+='&voice='+enc(voice);
 return request(path).then(function(data){
  var url=absolute(data.manifest_abs||data.manifest||data.url||'');
  return {url:url,data:data,seasons:seasonList(data)};
 });
}

var laterStoreKey='ua_search_later_v1';
function laterRead(){
 var rows=JSON.parse(localStorage.getItem(laterStoreKey)||'[]');
 if(!Array.isArray(rows))throw Error('Невірний формат списку');
 return rows;
}
function laterItems(){
 try{
  var rows=laterRead().filter(function(it){return it&&availableItem(it)&&visibleTitle(it);});
  return enrichCards(rows);
 }catch(e){note('Не вдалося прочитати список «Переглянути пізніше»');return [];}
}
function laterHas(it){
 try{return laterRead().some(function(row){return row&&cardKey(row)===cardKey(it);});}
 catch(e){return false;}
}
function laterToggle(it){
 try{
  var key=cardKey(it);
  if(!key||it.media_type==='person')return false;
  var rows=laterRead(),next=rows.filter(function(row){return !row||cardKey(row)!==key;});
  var adding=next.length===rows.length;
  if(adding){
   // Save only catalog fields, never player state or temporary streams.
   var entry={};
   ['url','id','title','name','original_title','original_name','poster','poster_path','img','year','rating','external_source','media_type','age_rating','tmdb_id','uakino_id'].forEach(function(field){
    if(typeof it[field]==='string'||typeof it[field]==='number')entry[field]=it[field];
   });
   next.unshift(entry);
  }
  localStorage.setItem(laterStoreKey,JSON.stringify(next));
  note(adding?'Додано до «Переглянути пізніше»':'Прибрано з «Переглянути пізніше»');
  return true;
 }catch(e){note('Не вдалося зберегти зміни у списку');return false;}
}
var watchStoreKey='ua_search_watch_v1', watchSession=null;
function watchComplete(s,e,pos,dur){
 return isFinite(pos)&&isFinite(dur)&&dur>0&&((s||e)?pos/dur>=0.95:pos/dur>0.90);
}
function watchRead(includeShort){
 try{
  var all=JSON.parse(localStorage.getItem(watchStoreKey)||'{}')||{};
  Object.keys(all).forEach(function(k){
   var r=all[k];
   // Older versions saved brief starts. Exclude them from lists and resume.
   if(!r||(!includeShort&&!r.done&&(!isFinite(r.pos)||r.pos*1000<watchMinimumMs))){
    delete all[k];
    return;
   }
   if(!r.done&&!r.s&&!r.e&&watchComplete(0,0,r.pos,r.dur))r.done=true;
  });
  return all;
 }catch(e){return {};}
}
function watchKey(it,s,e){return (it.tmdb_id?'tmdb:'+it.tmdb_id:(it.external_source||'uakino')+':'+itemKey(it))+':'+(s||0)+':'+(e||0);}
function watchGet(it,s,e){return watchRead()[watchKey(it,s,e)]||null;}
function watchSave(it,s,e,pos,dur,done){
 var all=watchRead(true),key=watchKey(it,s,e);
 all[key]={item:it,s:s||0,e:e||0,pos:pos||0,dur:dur||0,done:!!done||watchComplete(s,e,pos,dur),updated:Date.now()};
 var keys=Object.keys(all).sort(function(a,b){return all[b].updated-all[a].updated;});
 keys.slice(500).forEach(function(k){delete all[k];});
 try{localStorage.setItem(watchStoreKey,JSON.stringify(all));}catch(e){log(e.message);}
}
function watchLatest(it,history){var all=history||watchRead(),prefix=watchKey(it,0,0).replace(/:0:0$/,'');return Object.keys(all).filter(function(k){return k.indexOf(prefix+':')===0;}).map(function(k){return all[k];}).sort(function(a,b){return b.updated-a.updated;})[0];}
function watchTime(n){n=Math.floor(n||0);return [Math.floor(n/3600),Math.floor(n/60)%60,n%60].map(function(v){return ('0'+v).slice(-2);}).join(':');}
function watchBar(record){
 if(!record||(!record.done&&!(record.pos>0)))return null;
 var p=record.done?100:Math.min(100,Math.floor(record.pos/(record.dur||1)*100));
 var box=$('<div></div>').css({margin:'0.35em 0',fontSize:'0.75em',color:record&&record.done?'#54c77a':'#e6ad45'});
 var bar=$('<div></div>').css({height:'0.3em',background:'#555',borderRadius:'1em',overflow:'hidden'});
 bar.append($('<div></div>').css({width:p+'%',height:'100%',background:record&&record.done?'#54c77a':'#e6ad45'}));
 box.append(bar,$('<div></div>').text(record.done?'✓ Переглянуто':p+'% · '+watchTime(record.pos)));return box;}
var watchMinimumMs=300000;
function watchStart(it,s,e,restart){
 var record=restart?null:watchGet(it,s,e);
 watchSession={it:it,s:s,e:e,record:record,video:null,until:Date.now()+45000,last:0,
  elapsed:0,since:null,qualified:!!(record&&!record.done&&record.pos>0)};
}
function watchClock(){return typeof performance!=='undefined'&&performance.now?performance.now():Date.now();}
function watchEvent(ev){
 var w=watchSession,v=ev.target,type=ev.type;
 if(!w||!v||v.tagName!=='VIDEO')return;
 if(!w.video){
  if(type!=='playing'||Date.now()>w.until)return;
  w.video=v;
  if(w.record&&!w.record.done&&w.record.pos>0&&isFinite(v.duration)&&w.record.pos<v.duration){
   try{v.currentTime=w.record.pos;}catch(e){}
  }
 }
 if(w.video!==v)return;
 // Count playback time, not the seek position. Pauses and buffering do not count.
 var now=watchClock();
 if(type==='playing'){
  if(w.since===null&&!v.seeking)w.since=now;
  return;
 }
 if(w.since!==null){
  w.elapsed+=Math.max(0,now-w.since);
  w.since=type==='timeupdate'?now:null;
 }
 if(type==='waiting'||type==='seeking')return;
 if(type==='seeked'){
  if(!v.paused&&!v.seeking&&v.readyState>=3)w.since=now;
  return;
 }
 if(type==='ended')watchSession=null;
 if(!w.qualified&&w.elapsed<watchMinimumMs)return;
 if(!isFinite(v.duration)||v.duration<=0||!isFinite(v.currentTime))return;
 var done=type==='ended'||watchComplete(w.s,w.e,v.currentTime,v.duration);
 if(type==='timeupdate'&&w.last&&Date.now()-w.last<10000&&!(done&&!w.completed))return;
 if(v.currentTime<1&&type!=='ended')return;
 w.qualified=true;w.last=Date.now();w.completed=done;
 watchSave(w.it,w.s,w.e,v.currentTime,v.duration,done);
}
['playing','waiting','seeking','seeked','timeupdate','pause','ended'].forEach(function(event){document.addEventListener(event,watchEvent,true);});
function playStream(it,stream) {
 var url = stream.url;
 var item = {
  title:titleOf(it),
  url:url,
  hls_type:'hlsjs'
 };

 if(stream.data && Array.isArray(stream.data.subs)) {
  item.subtitles = stream.data.subs.map(function(s) {
   return {
    label:s.label || 'Субтитри',
    url:absolute(s.url)
   };
  });
 }

 try {
  Lampa.Player.play(item);
  Lampa.Player.playlist([item]);
 } catch(e) {
  note('Помилка плеєра: '+e.message);
 }
}

var uaActorPhotos={};
try{uaActorPhotos=JSON.parse(localStorage.getItem('ua_actor_photos_v1')||'{}')||{};}catch(e){}
function actorKeys(name){
 return String(name||'').replace(/([а-яіїєґ])([A-Z])/g,'$1|$2').split('|').map(function(n){return n.trim().toLowerCase().replace(/\s+/g,' ');}).filter(Boolean);
}
function rememberActor(name,photo){
 if(!/^https?:\/\//i.test(photo||''))return;
 actorKeys(name).forEach(function(k){uaActorPhotos[k]=photo;});
 var keys=Object.keys(uaActorPhotos);while(keys.length>500)delete uaActorPhotos[keys.shift()];
 try{localStorage.setItem('ua_actor_photos_v1',JSON.stringify(uaActorPhotos));}catch(e){}
}
function actorPhoto(name){var keys=actorKeys(name);for(var i=0;i<keys.length;i++)if(Object.prototype.hasOwnProperty.call(uaActorPhotos,keys[i]))return uaActorPhotos[keys[i]];return '';}
function castOf(it) {
 var raw = it.cast || it.actors || it.stars || [];

 if(typeof raw==='string') {
  return raw.split(/[,;]/).map(function(s) {
   return {name:s.trim()};
  }).filter(function(a) {
   return !!a.name;
  });
 }

 if(!Array.isArray(raw)) return [];

 return raw.map(function(a) {
  if(typeof a==='string') return {name:a};

  return {
   name:a.name || a.actor || '',
   character:a.character || a.role || '',
   photo:a.profile_path ? (/^https?:|^\/\//i.test(a.profile_path)?absolute(a.profile_path):'https://image.tmdb.org/t/p/w185/'+String(a.profile_path).replace(/^\//,'')) : (a.photo || a.image || '')
  };
 }).filter(function(a) {
  return !!a.name;
 });
}

function reactionsOf(it) {
 var r = it.reactions || it.votes || it.uakino_reactions || {};

 var likes = it.likes;
 var dislikes = it.dislikes;

 if(likes == null) likes = r.likes != null?r.likes:r.like;
 if(dislikes == null) dislikes = r.dislikes != null?r.dislikes:r.dislike;
 if(likes == null) likes=it.uakino_likes;
 if(dislikes == null) dislikes=it.uakino_dislikes;

 if(likes == null && dislikes == null)
  return null;

 return {
  likes:Number(likes)||0,
  dislikes:Number(dislikes)||0
 };
}

/* ============================================
   CONTROLLER / SEARCH FIX
============================================ */

var searchSession = null;
var searchSessionId = 0;

function controllerName() {
 try {
  var state=Lampa.Controller.enabled();
  return typeof state==='string'?state:String(state&&state.name||'');
 } catch(e) {
  return '';
 }
}

function menuElement() {
 return $('.menu [data-uas133="menu"]').first();
}

function focusMenu() {
 try {
  Lampa.Controller.toggle('menu');

  var el = menuElement();

  if(el.length) {
   Lampa.Controller.collectionSet($('.menu'));
   Lampa.Controller.collectionFocus(el,$('.menu'));
  }

  log('Menu focus restored',controllerName());
 } catch(e) {
  log('Menu focus error',e.message);

  try {Lampa.Controller.toggle('menu');}
  catch(err) {}
 }
}

function restoreAfterSearch(session,reason) {
 if(!session || session.finished) return;

 session.finished = true;

 log('Restore requested:',reason);

 if(session.cleanup) session.cleanup();
 if(session.observer) {
  try {session.observer.disconnect();}
  catch(e) {}
 }
 if(session.timer) clearInterval(session.timer); if(session.backTimer)  clearTimeout(session.backTimer); if(searchSession === session)
  searchSession = null;

 // Let Lampa finish closing its input/modal first.
 setTimeout(function() {
  log('Controller before restore:',controllerName());

  focusMenu();

  setTimeout(function() {
   var current = controllerName();

   log('Controller after restore:',current);

   // Second activation handles delayed input cleanup.
   if(current !== 'menu') focusMenu();
  },180);

 },120);
}

function finishSearch(session,value) {
 if(!session || session.finished) return;

 var text = String(value || '').trim();

 if(text) {
  session.finished = true;
  if(session.cleanup) session.cleanup();

  if(session.observer) {
   try {session.observer.disconnect();}
   catch(e) {}
  }

  if(session.timer) clearInterval(session.timer);
  if(session.backTimer) clearTimeout(session.backTimer);

  if(searchSession === session)
   searchSession = null;

  log('Search submitted:',text);

  show(text,session.category||'new','Пошук: '+text);

 } else {
  restoreAfterSearch(session,'empty callback');
 }
}

function isSearchInputVisible() {
 // These selectors are intentionally broad:
 // Lampa skins can render different keyboard layouts.
 var selectors = [
  '.input--visible',
  '.input__body:visible',
  '.simple-keyboard:visible',
  '.keyboard:visible',
  '.modal--visible',
  '.modal:visible input',
  '.input:visible input',
  'input:focus',
  'textarea:focus'
 ];

 for(var i=0;i<selectors.length;i++) {
  try {
   if($(selectors[i]).length) return true;
  } catch(e) {}
 }

 return false;
}

function search(category) {
 if(searchSession && !searchSession.finished) {
  log('Search already active');
  return;
 }

 var session = {
  id:++searchSessionId,
  category:typeof category==='string'?category:(UA_KINO_ENABLED?'new':'ext_uaserials'),
  finished:false,
  openedAt:Date.now(),
  seenInput:false,
  observer:null,
  timer:null,
  backTimer:null,
  lastController:controllerName()
 };

 searchSession = session;

 log('Opening search, controller:',session.lastController);

 // Important:
 // Do not restore the old "select" controller.
 // The category picker is already closed.
 function cancelledByBack() {
  if(session.finished) return;
  if(session.backTimer) clearTimeout(session.backTimer);
  session.backTimer = setTimeout(function() {
   if(session.finished) return;

   log('Back detected, controller:',controllerName());

   // The keyboard has had time to process Back.
   restoreAfterSearch(session,'Back key');
  },160);
 }

 function onKey(e) {
  if(session.finished) return;

  var key = e.key || '';
  var code = e.keyCode || e.which;

  if(
   key==='Escape' ||
   key==='BrowserBack' ||
   key==='GoBack' ||
   code===27 ||
   code===461 ||
   code===10009
  ) {
   cancelledByBack();
  }
 }

 document.addEventListener('keydown',onKey,true);

 var originalFinish = finishSearch;

 function cleanupListener() {
  document.removeEventListener('keydown',onKey,true);
 }

 var oldRestore = restoreAfterSearch;

 // Listener is removed by the session cleanup.
 session.cleanup = cleanupListener;

 try {
  Lampa.Input.edit({
   title:'Пошук UAKino',
   value:'',
   free:true
  },function(value) {
   cleanupListener();
   originalFinish(session,value);
  });
 } catch(e) {
  cleanupListener();
  log('Input error:',e.message);
  restoreAfterSearch(session,'input exception');
  return;
 }

 // Observe changes to input/modal DOM.
 // This is a fallback for Lampa builds where Back
 // closes the input without invoking its callback.
 try {
  session.observer = new MutationObserver(function() {
   if(session.finished) return;

   if(isSearchInputVisible())
    session.seenInput = true;

   if(
    session.seenInput &&
    !isSearchInputVisible() &&
    Date.now()-session.openedAt>350
   ) {
    cleanupListener();
    restoreAfterSearch(session,'input removed');
   }
  });

  session.observer.observe(document.body,{
   childList:true,
   subtree:true,
   attributes:true,
   attributeFilter:['class','style']
  });
 } catch(e) {
  log('Observer unavailable:',e.message);
 }

 // Fallback for native keyboard implementations.
 var ticks = 0;

 session.timer = setInterval(function() {
  if(session.finished) {
   clearInterval(session.timer);
   cleanupListener();
   return;
  }

  ticks++;

  var visible = isSearchInputVisible();

  if(visible) session.seenInput = true;

  if(
   session.seenInput &&
   !visible &&
   ticks>5
  ) {
   cleanupListener();
   restoreAfterSearch(session,'keyboard disappeared');
   return;
  }

  // Do not leave a permanent polling timer.
  if(ticks>=300) {
   clearInterval(session.timer);
   log('Search watcher timeout');
  }

 },100);

 // Wrap cleanup to also remove the keyboard listener.
 var originalCleanup = session.cleanup;

 session.cleanup = function() {
  originalCleanup();
 };
}

/* ============================================
   CATALOG COMPONENT
============================================ */

function Page(o) {
 var root,scroll,filterBar,statusBar,body,detail;
 var tiles=[],filters=[],detailControls=[];
 function byRating(a,b){return ratingOf(b)-ratingOf(a);}
 var ratingOrder=null;
 var allItems=[],visibleItems=[],seen={},drawnRevision=hiddenRevision;

 var cursor=0,filterCursor=0,detailCursor=0;
 var zone='tiles',view='catalog';

 var selected=null;
 var uaCatalog=null,detailLoading=false,detailError='',externalCandidates=[],detailModalOpen=false;
 var stream=null;

 var page=0;
 var loading=false;
 var hasMore=true;
 var started=false;
 var destroyed=false;
 var requestId=0;
 var detailRequest=0;
 var emptyPages=0;

 var category=o.cat || 'new';
 var query=String(o.query || '');
 var section=EXTERNAL_SOURCES[category.slice(4)];
 var linkedPages=!!(section&&section.linkedPages);
 var uaDirect=/^ext_uaserials(?:_series)?$/.test(category)&&!!query;
 var flixSearch=/^ext_uafix(?:_series|_cartoons|_animated_series)?$/.test(category)&&query.trim();
 var flixFilters=/^ext_uafix(?:_series|_cartoons|_animated_series)?$/.test(category)&&!query;
 var xf=null,pendingXF=null,xfLocal={},localRatingSort=false;
 var collections={genre:[],year:[]},flixRating=0;
 var uaMovieFilters=category==='ext_uaserials'&&!query;
 var appliedUrl=uaDirect?'https://uaserials.com/search/'+enc(query.trim())+'/':'';
 var nextAppliedUrl=appliedUrl,visitedApplied={};
 var genreMap={drama:29,comedy:30,romance:31,sciencefiction:32,fantasy:33,horror:34,thriller:35,mystery:36,crime:37,action:38,western:39,family:40,adventure:41,history:42,war:43,music:44,musical:45,biography:46,documentary:47,sport:48,short:53};

 var settings={
  year:'all',
  genre:'all',
  rating:0,
  sort:'default'
 };

 function active() {
  if(destroyed) return false;

  try {
   var a=Lampa.Activity.active();
   return !!(a && a.component===COMPONENT);
  } catch(e) {
   return false;
  }
 }

 function focus(el) {
  if(!el || !active() || detailModalOpen) return;
  if(!$.contains(document,el)) return;
  try {
   var wrap=scroll.render();
   Lampa.Controller.collectionSet(wrap);
   Lampa.Controller.collectionFocus($(el),wrap);
   // Lampa.Scroll uses translate3d on TV, not native scrollTop.
   // Its viewport must be sized by Layer before update can move rows.
   scroll.update($(el),true);
  } catch(e) { log('Focus error:',e.message); }
 }

 function focusTile(n) {
  if(!tiles.length) return;

  zone='tiles';
  cursor=Math.max(0,Math.min(tiles.length-1,n));
  focus(tiles[cursor]);
 }

 function focusFilter(n) {
  if(!filters.length) return;

  zone='filters';
  filterCursor=Math.max(
   0,Math.min(filters.length-1,n)
  );
  focus(filters[filterCursor]);
 }

 function revealDetailCard(el){
  if(!el||!el.parentElement||!el.getBoundingClientRect)return;
  var track=el.parentElement;
  if(!track.classList.contains('uas133-episode-track')&&!track.classList.contains('uas133-cast'))return;
  var card=el.getBoundingClientRect(),box=track.getBoundingClientRect(),pad=8;
  if(card.left<box.left+pad)track.scrollLeft-=box.left+pad-card.left;
  else if(card.right>box.right-pad)track.scrollLeft+=card.right-box.right+pad;
 }
 function focusDetail(n) {
  if(!detailControls.length) return;

  zone='detail';
  detailCursor=Math.max(
   0,Math.min(detailControls.length-1,n)
  );
  var el=detailControls[detailCursor],row=$(el).attr('data-episode-row');
  if(row!==undefined&&row!==null){episodeRowCursor=Number(row);episodeColCursor=Number($(el).attr('data-episode-col'))||0;revealDetailCard(el);}
  focus(el);
 }

 function restoreFocus() {
  if(!active()||detailModalOpen) return;

  if(view==='detail')
   focusDetail(detailCursor);
  else if(zone==='filters')
   focusFilter(filterCursor);
  else if(tiles.length)
   focusTile(cursor);
  else
   focusFilter(filterCursor);
 }

 function columns() {  if(tiles.length<2) return 1;

  var y=tiles[0].getBoundingClientRect().top;
  var n=0;

  for(var i=0;i<tiles.length;i++) {
   if(Math.abs(
    tiles[i].getBoundingClientRect().top-y
   )>5) break;
   n++;
  }

  return Math.max(1,n); }
 function move(dir) {  if(!active()||detailModalOpen) return;

  if(view==='detail') {
   var currentEl=detailControls[detailCursor],currentRow=currentEl&&$(currentEl).attr('data-episode-row');
   if(detailCursor<actionCount){
    if(dir==='left'&&detailCursor===0)Lampa.Controller.toggle('menu');
    else if(dir==='left')focusDetail(detailCursor-1);
    else if(dir==='right')focusDetail(Math.min(actionCount-1,detailCursor+1));
    else if(dir==='up')Lampa.Controller.toggle('head');
    else if(dir==='down')focusDetail(actionCount);
    return;
   }
   if(currentRow!==undefined&&currentRow!==null){
    var rowNumber=Number(currentRow),col=Number($(currentEl).attr('data-episode-col'))||0;
    if(dir==='left'||dir==='right'){
     var nextCol=col+(dir==='left'?-1:1);
     if(episodeRows[rowNumber]&&episodeRows[rowNumber][nextCol]!==undefined)focusDetail(episodeRows[rowNumber][nextCol]);
     return;
    }
    if(dir==='up'){
     if(rowNumber>0&&episodeRows[rowNumber-1])focusDetail(episodeRows[rowNumber-1][Math.min(col,episodeRows[rowNumber-1].length-1)]);
     else focusDetail(actionCount+(castControls.length?1+castCursor:0));
     return;
    }
    if(dir==='down'){
     if(episodeRows[rowNumber+1])focusDetail(episodeRows[rowNumber+1][Math.min(col,episodeRows[rowNumber+1].length-1)]);
     return;
    }
   }
   if(detailCursor===actionCount){
    if(plotExpanded&&currentEl&&currentEl.clientHeight){
     var remaining=currentEl.scrollHeight-currentEl.clientHeight-currentEl.scrollTop;
     if((dir==='down'&&remaining>1)||(dir==='up'&&currentEl.scrollTop>1)){
      currentEl.scrollTop+=(dir==='down'?1:-1)*Math.floor(currentEl.clientHeight*0.8);
      return;
     }
    }
    if(dir==='down'&&castControls.length){focusDetail(actionCount+1+castCursor);return;}
   }else if(currentEl&&currentEl.hasAttribute('data-cast-index')){
    if(dir==='up'){focusDetail(actionCount);return;}
    if(dir==='left'||dir==='right'){
     var nextActor=castCursor+(dir==='left'?-1:1);
     if(nextActor>=0&&nextActor<castControls.length)focusDetail(actionCount+1+nextActor);
     return;
    }
   }
   if(dir==='up')focusDetail(Math.min(actionCursor,actionCount-1));
   if(dir==='down'&&episodeRows.length){
    var remembered=episodeRows[episodeRowCursor]||episodeRows[0];
    if(remembered.length)focusDetail(remembered[Math.min(episodeColCursor,remembered.length-1)]);
   }
   if(dir==='left')Lampa.Controller.toggle('menu');
   return;
  }

  if(zone==='filters') {
   if(dir==='left') {
    if(filterCursor===0)
     Lampa.Controller.toggle('menu');
    else
     focusFilter(filterCursor-1);
   }

   if(dir==='right')
    focusFilter(filterCursor+1);

   if(dir==='down' && tiles.length)
    focusTile(cursor);

   if(dir==='up')
    Lampa.Controller.toggle('head');

   return;
  }

  if(!tiles.length) {
   if(dir==='up') focusFilter(filterCursor);
   if(dir==='left') Lampa.Controller.toggle('menu');
   return;
  }

  var cols=columns();
  var next=cursor;

  if(dir==='up') {
   if(cursor<cols) {
    focusFilter(filterCursor);
    return;
   }

   next=cursor-cols;
  }

  if(dir==='down')
   next=Math.min(tiles.length-1,cursor+cols);

  if(dir==='left') {
   if(cursor%cols===0) {
    Lampa.Controller.toggle('menu');
    return;
   }

   next=cursor-1;
  }

  if(
   dir==='right' &&
   cursor%cols!==cols-1 &&
   cursor+1<tiles.length
  ) next=cursor+1;

  focusTile(next);

  if(
   dir==='down' &&
   category.indexOf('ext_')!==0 && cursor>=tiles.length-cols*3
  ) loadNext();
 }

 function updateStatus(msg) {
  if(!statusBar) return;

  statusBar.text(
   'Завантажено: '+allItems.filter(visibleTitle).length+
   ' · Показано: '+visibleItems.length+
   ' · Сторінка: '+page+
   (msg?' · '+msg:'')
  );
 }

 function applyFilters() {
  var result=allItems.filter(visibleTitle);
  if(uaDirect||uaMovieFilters||flixSearch)return result;
  if(flixFilters)Object.keys(xfLocal).forEach(function(key){
   var rule=xfLocal[key];
   result=result.filter(function(it){
    if(key==='god'&&Number(it.year))return Number(it.year)===Number(rule.value);
    return rule.urls[it.url]===true;
   });
  });
  if(flixFilters)return flixRating?result.filter(function(it){return ratingOf(it)>=flixRating;}):result;

  if(settings.sort==='rating'){
   if(!ratingOrder)ratingOrder=allItems.slice().sort(byRating);
   result=ratingOrder.filter(visibleTitle);
  }else ratingOrder=null;
  if(query) {
   var term=norm(query);

   result=result.filter(function(it) {
    return norm([
     it.title,
     it.name,
     it.original,
     it.original_title,
     it.original_name
    ].join(' ')).indexOf(term)>=0;
   });
  }

  if(settings.genre!=='all'){
   result=result.filter(function(it){return genresOf(it).indexOf(settings.genre)>=0;});
  }

  if(settings.year!=='all') {
   result=result.filter(function(it) {
    var y=yearOf(it);
    if(!y) return false;

    if(settings.year==='2020+')
     return y>=2020;

    if(settings.year==='2010-2019')
     return y>=2010 && y<=2019;

    if(settings.year==='before2010')
     return y<2010;

    if(/^\d{4}$/.test(String(settings.year)))
     return y===Number(settings.year);

    return true;
   });
  }

  if(settings.rating) {
   result=result.filter(function(it) {
    return ratingOf(it)>=settings.rating;
   });
  }

  if(settings.sort==='year') {
   result.sort(function(a,b) {
    return yearOf(b)-yearOf(a);
   });
  }

  if(settings.sort==='title') {
   result.sort(function(a,b) {
    return titleOf(a).localeCompare(titleOf(b),'uk');
   });
  }

  return result;
 }

 function posterState(){
  var later=Object.create(null);
  try{laterRead().forEach(function(row){if(row&&row.url)later[cardKey(row)]=true;});}catch(e){}
  return {later:later,history:watchRead()};
 }
 function updateCardStatus(el,it,state){
  if(!it||it.media_type==='person')return;
  var record=watchLatest(it,state.history);
  var movie=state.history[watchKey(it,0,0)];
  posterMarks(el.find('.uas133-poster').empty(),state.later[cardKey(it)],movie&&movie.done);
  el.find('.uas133-progress').empty().append(watchBar(record));
 }
 function makeCard(it,state) {
  var el=$(
   '<div class="uas133-card selector">'+
    '<div class="uas133-poster"></div>'+
    '<div class="uas133-name"></div>'+
    '<div class="uas133-meta"></div>'+
   '</div>'
  );

  if(/^ext_uafix(?:_series|_cartoons|_animated_series)?$/.test(category)&&hasFlixPoster(it))el.addClass('uas133-flix-card');
  var p=posterUrl(it);

  if(p) {
   el.find('.uas133-poster').css(
    'background-image',
    'url("'+p.replace(/"/g,'%22')+'")'
   );
  }

  el.find('.uas133-name').text(titleOf(it));
  if(it.original_title&&it.original_title!==titleOf(it))el.find('.uas133-name').after($('<div class="uas133-original"></div>').css({overflow:'hidden',whiteSpace:'nowrap',textOverflow:'ellipsis',fontSize:'0.85em',opacity:0.75}).text(it.original_title));
  el.find('.uas133-meta').text(it.media_type==='person'?'Актор':metadata(it));
  if(it.media_type!=='person'){
   el.append($('<div class="uas133-progress"></div>'));
   updateCardStatus(el,it,state||posterState());
  }

  el.on('hover:enter',function() {
   if(it.media_type==='person'){note('Фільмографія поки недоступна');return;}
   openDetails(it);
  });

  el.on('hover:focus',function() {
   zone='tiles';

   var n=tiles.indexOf(el[0]);
   if(n>=0){cursor=n;queueCardInfo(it,el);}
  });

  return el;
 }

 function draw(preserve) {
  if(destroyed) return;

  var oldKey=null;

  if(preserve && tiles[cursor])
   oldKey=$(tiles[cursor]).attr('data-key');

  drawnRevision=hiddenRevision;
  visibleItems=applyFilters();
  body.empty();
  tiles=[];

  if(!visibleItems.length) {
   body.append(
    $('<div class="uas133-empty"></div>')
     .text(
      loading ?
      'Завантаження…' :
      (category==='watch_later'&&!allItems.length?'Список порожній. Відкрийте картку фільму та виберіть закладку «Переглянути пізніше».':allItems.length&&!allItems.some(visibleTitle)?'Усі записи на цій сторінці приховано через 403':'Немає результатів для вибраних фільтрів')
     )
   );

   cursor=0;
   if(hasMore&&!loading){var more=$('<div class="uas133-filter selector"></div>').text('Завантажити ще');more.on('hover:focus',function(){zone='tiles';cursor=tiles.length-1;});more.on('hover:enter',function(){loadNext();});body.append(more);tiles.push(more[0]);try{Lampa.Layer.update();}catch(e){}}
   updateStatus(loading?'Завантаження…':hasMore?'Продовження вручну':'');
   return;
  }

  if(uaDirect)visibleItems=visibleItems.filter(function(it){return it.media_type!=='person';}).concat(visibleItems.filter(function(it){return it.media_type==='person';}));
  var grid=$('<div class="uas133-grid"></div>');
  // Layout depends on the section, even when every saved title comes from UAFLIX.
  if(/^ext_uafix(?:_series|_cartoons|_animated_series)?$/.test(category))grid.addClass('uas133-flix-grid');
  var split=uaDirect&&visibleItems.some(function(it){return it.media_type==='person';});
  if(split&&visibleItems[0].media_type!=='person')body.append($('<div class="uas133-heading"></div>').text('Фільми та серіали'));
  var marks=posterState();
  visibleItems.forEach(function(it,index) {
   if(split&&it.media_type==='person'&&(index===0||visibleItems[index-1].media_type!=='person')){
    if(index)body.append(grid);
    body.append($('<div class="uas133-heading"></div>').text('Актори'));
    grid=$('<div class="uas133-grid"></div>');
   }
   var el=makeCard(it,marks);

   el.attr('data-key',itemKey(it));
   grid.append(el);
   tiles.push(el[0]);

   if(oldKey && itemKey(it)===oldKey)
    cursor=index;
  });

  body.append(grid);
  if(category.indexOf('ext_')===0&&hasMore&&!loading){var more=$('<div class="uas133-filter selector"></div>').text('Завантажити ще');more.on('hover:focus',function(){zone='tiles';cursor=tiles.length-1;});more.on('hover:enter',function(){loadNext();});body.append(more);tiles.push(more[0]);}

  cursor=Math.max(
   0,Math.min(cursor,tiles.length-1)
  );

  var genreMissing=!flixFilters&&!uaMovieFilters&&settings.genre!=='all'&&allItems.length>0&&!allItems.some(function(it){return genresOf(it).length>0;});
  updateStatus(genreMissing?'Очікування метаданих жанрів':(loading?'Завантаження…':''));

  try {Lampa.Layer.update();}
  catch(e) {}

  if(started && active() && view==='catalog') {
   setTimeout(function() {
    if(started && active() && view==='catalog')
     restoreFocus();
   },80);
  }
 }

 function loadNext(replace) {
  // A hover event may also be passed here. Only apply replaces the list.
  var changing=flixFilters&&replace&&replace.flixApply===true;
  if(destroyed||loading)return;
  if(!changing){
   if(flixFilters&&pendingXF){updateStatus('Натисніть «Застосувати»');return;}
   if(!hasMore)return;
   if(appliedUrl&&!nextAppliedUrl){hasMore=false;return;}
   if(!appliedUrl&&page>=MAX_PAGES){
    hasMore=false;
    updateStatus('Ліміт сторінок');
    return;
   }
  }
  loading=true;

  var next=changing?1:page+1;
  var token=++requestId;

  updateStatus('Завантаження…');

  var requestedUrl=changing?replace.url:nextAppliedUrl;
  // One form field per POST. Only commit the final, verified page to the UI.
  function applyXF(){
   var fields=xf,changes=replace.reset?[{clear:true}]:Object.keys(pendingXF).map(function(k){return {key:k,value:pendingXF[k]};});
   changes.sort(function(a,b){return Number(b.key==='god')-Number(a.key==='god');});
   // Keep evidence from confirmed pages only. Never request individual cards.
   var local=replace.reset?{}:Object.assign({},xfLocal);
   function rememberLost(key,value,rows){
    var urls=Object.create(null);
    rows.forEach(function(it){if(it.url)urls[it.url]=true;});
    local[key]={value:value,urls:urls};
   }
   var previousRows=allItems;
   function step(index){
    if(destroyed||token!==requestId)return Promise.resolve();
    var wait=5000-(Date.now()-externalLastRequest);
    if(wait>0)return new Promise(function(resolve){setTimeout(resolve,wait);}).then(function(){return step(index);});
    updateStatus('Застосування фільтрів '+(index+1)+' з '+changes.length);
    var change=changes[index];
    return list(category,1,{xf:fields,change:change}).then(function(items){
     if(destroyed||token!==requestId)return;
     var current=items.xf;
     if(change.key)delete local[change.key];
     if(!xfMatches(fields,current,change)){
      var conflict=Object.keys(fields).filter(function(key){
       var expected=change.clear?'':key===change.key?change.value:fields[key].active;
       if(!current||!current[key])return true;
       if(current[key].active===expected)return false;
       if(change.clear||key===change.key||current[key].active||!expected||key==='default')return true;
       rememberLost(key,expected,previousRows);
       return false;
      });
      if(conflict.length)throw Error('UAFLIX не підтвердив фільтр «'+xfLabels[conflict[0]]+'». Вибір збережено');
      items.xfNotice='';
     }
     Object.keys(local).forEach(function(key){
      if(current[key]&&current[key].active===local[key].value)delete local[key];
     });
     previousRows=items;
     fields=items.xf;
     if(index+1<changes.length)return step(index+1);
     items.xfLocal=local;
     return items;
    });
   }
   return step(0);
  }
  function fetchPage(){
   if(destroyed||token!==requestId)return Promise.resolve();
   if((flixFilters||flixSearch)&&!changing&&next>1){
    var delay=5000-(Date.now()-externalLastRequest);
    if(delay>0){
     updateStatus('Сторінка '+next+' завантажиться через '+Math.ceil(delay/1000)+' с');
     return new Promise(function(resolve){setTimeout(resolve,delay);}).then(fetchPage);
    }
   }
   return list(category,next,{xf:xf,story:flixSearch,url:requestedUrl,root:changing?replace.url:appliedUrl});
  }
  var previousCount=visibleItems.length;
  var result=changing&&xf?applyXF():fetchPage();
  result.then(function(items) {
   if(destroyed || token!==requestId) return;

   if(changing)localRatingSort=false;
   if(flixFilters&&items.localRatingSort)localRatingSort=true;
   if(flixFilters&&items.xf&&!items.localRatingSort){
    xf=items.xf;
    if(changing){pendingXF=null;xfLocal=items.xfLocal||{};}
   }
   if(changing){
    appliedUrl=replace.url;visitedApplied={};allItems=[];seen={};emptyPages=0;cursor=0;
    flixRating=replace.rating;
   }
   if(items.collections)collections=items.collections;
   var batch=[];

   items.forEach(function(it) {
    var key=itemKey(it);

    if(!key || seen[key]) return;

    seen[key]=true;
    batch.push(it);
   });
   // Freeze earlier rows. Rank only unseen titles from the new page.
   if(localRatingSort)batch.sort(byRating);
   var added=batch.length;
   if(flixSearch&&next>1&&items.length&&!added){
    loading=false;hasMore=false;nextAppliedUrl='';
    draw(true);
    updateStatus('UAFLIX повторив попередні результати. Завантаження зупинено');
    return;
   }
   allItems=allItems.concat(batch);
   if(ratingOrder)ratingOrder=ratingOrder.concat(batch.slice().sort(byRating));

   page=next;
   loading=false;
   if(appliedUrl){visitedApplied[requestedUrl]=true;nextAppliedUrl=items.nextUrl||'';hasMore=!!nextAppliedUrl&&!visitedApplied[nextAppliedUrl]&&added>0;}

   if(linkedPages){nextAppliedUrl=items.nextUrl||'';hasMore=!!nextAppliedUrl&&(added>0||!!flixSearch)&&page<MAX_PAGES;}
   if((!items.length&&!(flixSearch&&hasMore))||category.indexOf('watch_')===0)
    hasMore=false;
   else if(!added) {
    emptyPages++;
    if(emptyPages>=2&&!flixSearch) hasMore=false;
   } else {
    emptyPages=0;
   }

   if(flixFilters){
    if(changing&&flixRating&&!allItems.some(ratingOf)){flixRating=settings.rating=0;note('У цій добірці немає оцінок');}
    renderFilters();
   }
   draw(!changing);
   if(changing&&!visibleItems.length&&active())focusFilter(0);
   if((flixFilters||flixSearch)&&!changing&&next>1&&!visibleItems.length&&active()&&view==='catalog')restoreFocus();
   // No background metadata requests: only explicit detail navigation.

   if(items.xfNotice)updateStatus(items.xfNotice);
   else if(flixFilters&&!changing&&next>1&&visibleItems.length===previousCount)
    updateStatus(hasMore?'На цій сторінці немає нових збігів. Можна завантажити наступну':'Нових збігів немає. Кінець каталогу');
   else if(localRatingSort)updateStatus('Сортування за рейтингом у межах сторінки');
   else if(Object.keys(xfLocal).length)updateStatus(visibleItems.length?'Збіги серед завантажених сторінок':'На завантажених сторінках немає підтверджених збігів');
   else if(!hasMore)
    updateStatus(linkedPages&&items.nextUrl&&page>=MAX_PAGES?'Ліміт сторінок':'Кінець каталогу');
   else if(query||!visibleItems.length)
    updateStatus('Для продовження завантажте наступну сторінку вручну');

  }).catch(function(e) {
   if(destroyed || token!==requestId) return;

   loading=false;
   updateStatus('Помилка: '+e.message);
   if(changing&&active())focusFilter(0);
  });
 }

 function selectOptions(title,items,callback) {
  Lampa.Select.show({
   title:title,
   items:items,

   onBack:function() {
    setTimeout(function() {
     if(active()) {
      Lampa.Controller.toggle('content');
      restoreFocus();
     }
    },70);
   },

   onSelect:function(it) {
    callback(it.value);

    try {Lampa.Select.hide();}
    catch(e) {}

    setTimeout(function() {
     if(active()) {
      Lampa.Controller.toggle('content');
      restoreFocus();
     }
    },70);
   }  });
 }

 function filterAction(type) {
  if(flixFilters){
   if(loading)return;
   if(xf){
    if(type==='reset'||type==='apply'){
     if(type==='apply'&&!pendingXF){note('Виберіть фільтр');return;}
     loadNext({flixApply:true,url:'',rating:0,reset:type==='reset'});
     return;
    }
    if(!xf[type])return;
    var applied=xfLocal[type]?xfLocal[type].value:xf[type].active;
    var choice=pendingXF&&type in pendingXF?pendingXF[type]:applied;
    selectOptions(xfLabels[type],xf[type].choices.map(function(entry){return {title:entry.title,value:entry.value,selected:entry.value===choice};}),function(v){
     if(!pendingXF)pendingXF={};
     if(v===applied)delete pendingXF[type];else pendingXF[type]=v;
     if(!Object.keys(pendingXF).length)pendingXF=null;
     renderFilters();updateStatus(pendingXF?'Натисніть «Застосувати»':'');
    });
    return;
   }
   if(type==='reset')settings={genre:'all',year:'all',rating:0,sort:'default'};
   if(type==='apply'||type==='reset'){
    var selectedRoot=settings.genre!=='all'?settings.genre:settings.year!=='all'?settings.year:'';
    renderFilters();
    if(page&&selectedRoot===appliedUrl){flixRating=settings.rating;draw(true);focusFilter(0);}
    else loadNext({flixApply:true,url:selectedRoot,rating:settings.rating});
    return;
   }
   if(type==='genre'||type==='year'){
    var options=[{title:type==='year'?'Усі роки':'Усі жанри',value:'all'}].concat(collections[type]);
    if(options.length===1){note('У каталозі немає посилань на ці добірки');return;}
    selectOptions(type==='year'?'Рік випуску':'Жанр',options,function(value){
     var other=type==='year'?'genre':'year';
     if(value!=='all'&&settings[other]!=='all'){
      settings[other]='all';note('Вибрано одну добірку UAFLIX. Попередній фільтр знято');
     }
     settings[type]=value;renderFilters();updateStatus('Натисніть «Застосувати»');
    });
    return;
   }
  }
  if(type==='apply'&&uaMovieFilters){
   if(loading)return;
   var y=settings.year,range=y==='2020+'?'2020;2026':y==='2010-2019'?'2010;2019':y==='before2010'?'1920;2009':/^\d{4}$/.test(y)?y+';'+y:'1920;2026';
   var url='https://uaserials.com/films/f/year='+range+'/imdb='+Number(settings.rating||0)+';10';
   if(genreMap[settings.genre])url+='/cat='+genreMap[settings.genre];
   appliedUrl=url;nextAppliedUrl=url;visitedApplied={};page=0;allItems=[];seen={};hasMore=true;emptyPages=0;loadNext();return;
  }
  if(type==='reset') {
   settings={
    year:'all',
    genre:'all',
    rating:0,
    sort:'default'
   };

   renderFilters();
   draw(true);   focusFilter(0);   return;
  }

  var choices=[];
  var title='';

  if(type==='year') {
   title='Рік випуску';
   choices=[
    {title:'Усі роки',value:'all'},    {title:'2020 і новіші',value:'2020+'},
    {title:'2010–2019',value:'2010-2019'},
    {title:'До 2010',value:'before2010'}
   ];
   choices.push({title:'──── Конкретний рік ────',value:'all'});
   for(var yr=new Date().getFullYear();yr>=1950;yr--)
    choices.push({title:String(yr),value:String(yr)});
  }

  if(type==='genre'){
   title='Жанр';
   choices=[{title:'Усі жанри',value:'all'}];
   UA_GENRES.forEach(function(g){if(!uaMovieFilters||genreMap[g[0]])choices.push({title:g[1],value:g[0]});});
   if(uaMovieFilters)choices=choices.concat([{title:'Мюзикл',value:'musical'},{title:'Біографічний',value:'biography'},{title:'Спортивний',value:'sport'},{title:'Короткометражний',value:'short'}]);
  }

  if(type==='rating') {
   title='Мінімальний рейтинг';

   choices=[
    {title:'Будь-який',value:0},
    {title:'Від 5',value:5},
    {title:'Від 6',value:6},
    {title:'Від 7',value:7},
    {title:'Від 8',value:8},
    {title:'Від 9',value:9}
   ];
  }

  if(type==='sort') {
   title='Сортування';

   choices=[
    {title:'Звичайне',value:'default'},
    {title:'За рейтингом',value:'rating'},
    {title:'За роком',value:'year'},
    {title:'За назвою',value:'title'}
   ];
  }
  selectOptions(title,choices,function(v){
   if(type==='sort')ratingOrder=null;
   settings[type]=v;
   renderFilters();
   if(flixFilters){updateStatus('Натисніть «Застосувати»');return;}
   draw(true);
   // Filters never initiate background requests.
  });
 }
 function renderFilters(){
  filterBar.empty();
  filters=[];
  var names={default:'Звичайне',rating:'Рейтинг',year:'Рік',title:'Назва'};
  if(uaDirect||flixSearch)return;
  var pairs=[
   ['genre','Жанр: '+(settings.genre==='all'?'Усі':(UA_GENRES.filter(function(g){return g[0]===settings.genre;})[0]||['','Усі'])[1])],
   ['year','Рік: '+(settings.year==='all'?'Усі':settings.year)],
   ['rating','Рейтинг: '+(settings.rating||'Усі')],
   ['sort','Сортування: '+names[settings.sort]],
   ['reset','Скинути']
  ];
  if(flixFilters){
   ['genre','year'].forEach(function(key,i){
    var choice=collections[key].filter(function(c){return c.value===settings[key];})[0];
    pairs[i][1]=(i?'Рік: ':'Жанр: ')+(choice?choice.title:'Усі');
   });
   if(!allItems.some(ratingOf)&&!settings.rating)pairs.splice(2,1);
  }
  if(uaMovieFilters||flixFilters){pairs=pairs.filter(function(p){return p[0]!=='sort';});pairs.push(['apply','Застосувати']);}
  if(flixFilters&&xf){
   pairs=[];
   Object.keys(xfLabels).forEach(function(key){
    var field=xf[key];if(!field)return;
    var pending=pendingXF&&key in pendingXF;
    var val=pending?pendingXF[key]:xfLocal[key]?xfLocal[key].value:field.active;
    var opt=field.choices.filter(function(c){return c.value===val;})[0];
    pairs.push([key,xfLabels[key]+(val&&opt?': '+opt.title:'')+(pending?' *':'')]);
   });
   pairs.push(['reset','Скинути'],['apply','Застосувати']);
  }
  pairs.forEach(function(pair){
   var el=$('<div class="uas133-filter selector"></div>').text(pair[1]);
   el.on('hover:enter',function(){filterAction(pair[0]);});
   el.on('hover:focus',function(){zone='filters';filterCursor=filters.indexOf(el[0]);});
   filterBar.append(el);
   filters.push(el[0]);
  });
 }
 var actionBar,actionCount=0,actionCursor=0,castControls=[],castCursor=0,plotExpanded=false;
 function posterMarks(poster,saved,done){
  if(!saved&&!done)return;
  var row=$('<div class="uas133-marks"></div>');
  if(saved)row.append($('<span class="uas133-mark-later" role="img" aria-label="Переглянути пізніше"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 3h12a1 1 0 0 1 1 1v18l-7-4.6L5 22V4a1 1 0 0 1 1-1Z"/></svg></span>'));
  if(done)row.append($('<span class="uas133-mark-done" role="img" aria-label="Переглянуто"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="m4 12 5 5L20 6"/></svg></span>'));
  poster.append(row);
 }

 var actionPaths={
  play:'<circle cx="12" cy="12" r="9"/><path d="M10 8.5 16 12l-6 3.5z" fill="currentColor" stroke="none"/>',
  later:'<path d="M5 3h14v18l-7-4.5L5 21z"/>',
  watched:'<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  restart:'<path d="M4 10a8 8 0 1 1 1 7M4 4v6h6"/>',
  audio:'<path d="M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4"/>',
  source:'<path d="m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5"/>',
  back:'<path d="M20 12H4m7-7-7 7 7 7"/>'
 };
 function addDetailControl(key,label,fn,marked){
  var el=$('<div class="uas133-action selector" role="button"></div>').attr('data-action',key).attr('aria-label',label);
  if(marked!==undefined)el.attr('aria-pressed',String(!!marked));
  el.append('<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">'+actionPaths[key]+'</svg>');
  el.append($('<span></span>').text(label));
  el.on('hover:enter',fn);
  el.on('hover:focus',function(){
   zone='detail';actionCursor=detailCursor=detailControls.indexOf(el[0]);
   var bar=el[0].parentNode;
   if(bar)bar.scrollLeft=Math.max(0,el[0].offsetLeft-(bar.clientWidth-el[0].offsetWidth)/2);
  });
  el.on('transitionend',function(e){
   if(e.target!==el[0]&&el.hasClass('focus')&&el[0].parentNode){
    var bar=el[0].parentNode;
    if(el[0].offsetLeft+el[0].offsetWidth>bar.scrollLeft+bar.clientWidth)bar.scrollLeft=el[0].offsetLeft;
   }
  });
  actionBar.append(el);detailControls.push(el[0]);actionCount++;
 }
 var selectedSeason=0,selectedEpisode=0,selectedVoice='';
 var episodeRows=[],episodeRowCursor=0,episodeColCursor=0;
 function hasFlixPoster(item){
  return !!item&&(item.external_source==='UAFLIX'||/^https:\/\/(?:www\.)?uafix\.(?:net|cc)\//i.test(item.url||''));
 }
 function isUASerials(item) {
  return !!(item && /^https:\/\/(?:www\.)?(?:uaserials\.com|cikava-ideya\.top|uafix\.(?:cc|net))\//i.test(item.url || ''));
 }
 function sourceSeries() {
  return uaCatalog && window.UASerialsTortuga.serial(selected,uaCatalog);
 }
 function uaSeasons() {
  if (!uaCatalog || !sourceSeries()) return [];
  var groups={};
  uaCatalog.episodes.forEach(function(e){
   var sn=Number(e.season)||1,en=Number(e.number)||1;
   if(!groups[sn])groups[sn]={number:sn,episodes:[]};
   groups[sn].episodes.push({number:en,raw:{title:e.title,poster:e.poster},voices:e.voices.map(function(v){return v.name;})});
  });
  return Object.keys(groups).map(function(k){groups[k].episodes.sort(function(a,b){return a.number-b.number;});return groups[k];}).sort(function(a,b){return a.number-b.number;});
 }
 function setUaStream(){
  if(!uaCatalog||!uaCatalog.episodes.length)return;
  var first=uaCatalog.episodes[0];
  if(!selectedSeason)selectedSeason=Number(first.season)||1;
  if(!selectedEpisode)selectedEpisode=Number(first.number)||1;
  stream=window.UASerialsTortuga.choose(uaCatalog,selectedSeason,selectedEpisode,selectedVoice);
  selectedVoice=stream.voice;
  stream.seasons=uaSeasons();
 }
 function accessDenied(error){
  return !!window.UASerialsTortuga.denial(error)||!!(error&&error.bodyCode)||/Сервер відмовив у доступі|Сервер обмежив частоту запитів/.test(error&&error.message||'');
 }
 function checkPlaybackAccess(fresh){
  if(/\.mp4(?:[?#]|$)/i.test(fresh.url))return Promise.resolve(fresh);
  return http(fresh.url,false).then(function(text){
   var code=window.UASerialsTortuga.denial(text);
   if(code)throw window.UASerialsTortuga.accessFailure(code);
   return fresh;
  }).catch(function(error){
   if(accessDenied(error)){
    window.UASerialsTortuga.debugRecord('manifest',{status:error.status,outcome:'denied'});
    throw error;
   }
   return fresh;
  });
 }
 function uaBrowserFallback(){return false;}
 function openUaOriginal(){
  if(!uaBrowserFallback())return;
  try{
   var url=new URL(selected.url);
   if(url.protocol!=='https:'||url.hostname!=='uaserials.com'||url.username||url.password)throw Error('Некоректна адреса джерела');
   var link=document.createElement('a');link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';document.body.appendChild(link);link.click();link.parentNode.removeChild(link);
   note('Якщо браузер не відкрився, відкрийте UA Serials вручну');
  }catch(e){note(e.message);}
 }
 function playSelected(){if(uaBrowserFallback())return openUaOriginal();startPlayback(false);}
 function startPlayback(serialMode,restart){
  if(!selected)return;
  if(uaBrowserFallback())return openUaOriginal();
  if(accessDenied(Error(detailError)))return note(detailError);
  if(isUASerials(selected)&&/Параметри TortugaCore не знайдено|У player-control не знайдено|Сервер відмовив у доступі|Сервер обмежив частоту запитів/.test(detailError))return note('Відтворення недоступне: '+detailError);
  if(stream&&stream.blocked)return note(stream.blocked);
  if(detailLoading||detailModalOpen)return note('Завантаження відео…');
  var item=selected,token=++detailRequest,sn=selectedSeason,en=selectedEpisode;
  var focusRow=episodeRowCursor,focusCol=episodeColCursor;
  detailLoading=true;detailError='';renderDetails();
  function current(){return !destroyed&&token===detailRequest&&selected===item&&view==='detail';}
  function restore(){
   if(!current())return;
   if(detailControls[detailCursor]&&detailControls[detailCursor].hasAttribute('data-episode-row')&&episodeRows[focusRow]&&episodeRows[focusRow][focusCol]!==undefined)detailCursor=episodeRows[focusRow][focusCol];
   if(active()){Lampa.Controller.toggle('content');restoreFocus();}
  }
  function acceptCatalog(data){
   if(!current())return false;
   uaCatalog=data;
   return true;
  }
  var resolver=isUASerials(item)?window.UASerialsTortuga.resolve(item,sn,en,selectedVoice,uaCatalog,acceptCatalog):item.external_source?Promise.resolve(stream):resolveStream(item,sn,en,selectedVoice);
  resolver.then(function(fresh){
   if(!current())return;
   if(!fresh||!fresh.url)throw Error('Відеопосилання серії не отримано');
   if(serialMode&&!isUASerials(item)&&fresh.data&&fresh.data.current&&fresh.data.current.episode&&Number(fresh.data.current.episode)!==en)throw Error('Джерело повернуло іншу серію');
   return checkPlaybackAccess(fresh);
  }).then(function(result){
   if(!result||!current())return;
   stream=result;detailLoading=false;renderDetails();
   watchStart(item,serialMode?sn:0,serialMode?en:0,restart);
   playStream({title:titleOf(item)+(serialMode?' · Сезон '+sn+' · Серія '+en:'')},stream);
  }).catch(function(error){
   if(!current())return;
   if(hideDeniedTitle(item,error)){leaveHiddenTitle();return;}
   detailModalOpen=false;detailLoading=false;detailError=error.message;renderDetails();restore();note(detailError);
  });
 }
 function loadEpisode(){
  if(!selected)return;
  var item=selected,token=++detailRequest,focusRow=episodeRowCursor,focusCol=episodeColCursor;
  stream=null;detailLoading=false;detailError='';
  if(isUASerials(item)){
   try{setUaStream();renderDetails();}catch(e){detailError=e.message;renderDetails();}
   return;
  }
  renderDetails();
  resolveStream(item,selectedSeason,selectedEpisode,selectedVoice).then(function(result){
   if(destroyed||token!==detailRequest||selected!==item)return;
   if(result.data&&result.data.current&&selectedEpisode&&episodeNumber(result.data.current.episode)!==selectedEpisode){note('UAKino не підтвердив вибрану серію; перевір параметри API');}
   stream=result;renderDetails();
   if(detailControls[detailCursor]&&detailControls[detailCursor].hasAttribute('data-episode-row')&&episodeRows[focusRow]&&episodeRows[focusRow][focusCol]!==undefined)detailCursor=episodeRows[focusRow][focusCol];
  }).catch(function(e){if(token===detailRequest)detail.find('.uas133-stream-status').text('Помилка: '+e.message);});
 }
 function renderDetails(){
  if(destroyed||view!=='detail'||!selected)return;
  var previous=detailControls[detailCursor],previousKey=previous&&previous.getAttribute('data-action');
  detail.empty();
  var plotOffset=detailControls[actionCount]&&detailControls[actionCount].scrollTop||0;
  detailControls=[];episodeRows=[];castControls=[];actionCount=0;
  actionBar=$('<div class="uas133-actions" role="group" aria-label="Дії"></div>');
  var head=$('<div class="uas133-detail-head"></div>');
  var image=$('<div class="uas133-detail-poster"></div>');
  if(hasFlixPoster(selected))image.addClass('uas133-flix-detail');
  var p=posterUrl(selected);
  if(p)image.css('background-image','url("'+p.replace(/"/g,'%22')+'")');
  var info=$('<div class="uas133-detail-info"></div>');
  info.append($('<div class="uas133-detail-title"></div>').text(titleOf(selected)));
  info.append($('<div class="uas133-meta"></div>').text(metadata(selected)));
  if(isUASerials(selected))info.append($('<div class="uas133-genres"></div>').text(detailGenres(selected)));
  var ageLimit=displayAge(selected);
  if(ageLimit)info.append($('<div class="uas133-age"></div>').text('Вікове обмеження: '+ageLimit));
  var reactions=reactionsOf(selected);
  if(reactions)info.append($('<div class="uas133-reactions"></div>').text('Реакції · 👍 '+reactions.likes+'   👎 '+reactions.dislikes));
  info.append(actionBar);
  head.append(image,info);
  detail.append(head);
  var description=$('<div class="uas133-description selector uas133-detail-summary"></div>').text(selected.overview||selected.description||selected.plot||selected.short_story||'Опис відсутній');
  description.on('hover:focus',function(){zone='detail';detailCursor=actionCount;});
  description.attr('data-expanded',plotExpanded?'1':'0');
  description.on('hover:enter',function(){
   if(!plotExpanded&&this.scrollHeight<=this.clientHeight+1){focusDetail(actionCursor);return;}
   plotExpanded=!plotExpanded;
   description.attr('data-expanded',plotExpanded?'1':'0');
   description[0].scrollTop=0;
   focusDetail(actionCount);
  });
  detail.append(description);
  if(plotExpanded)description[0].scrollTop=plotOffset;
  var actors=castOf(selected);
  if(actors.length){
   detail.append($('<div class="uas133-heading"></div>').text('Актори'));
   var row=$('<div class="uas133-cast"></div>');
   actors.slice(0,20).forEach(function(actor,index){
    var el=$('<div class="uas133-actor selector"></div>').attr('data-cast-index',index);
    el.on('hover:focus',function(){
     zone='detail';castCursor=index;detailCursor=actionCount+1+index;
     revealDetailCard(el[0]);
    });
    el.on('hover:enter',function(){focusDetail(actionCount);});
    castControls.push(el[0]);
    var photo=$('<div class="uas133-actor-photo"></div>');
    photo.css({backgroundSize:'cover',backgroundPosition:'center'});
    var placeholder=$('<div></div>').css({display:'flex',height:'100%',alignItems:'center',justifyContent:'center',opacity:0.55}).text(actor.name.split(/\s+/).slice(0,2).map(function(n){return n.charAt(0);}).join(''));
    photo.append(placeholder);
    var actorImage=actor.photo||actorPhoto(actor.name);
    if(actorImage){var src=absolute(actorImage,selected.url),img=new Image();img.onload=function(){photo.css('background-image','url("'+src.replace(/"/g,'%22')+'")');placeholder.remove();};img.src=src;}
    el.append(photo,$('<div></div>').text(actor.name),$('<small></small>').text(actor.character||''));
    row.append(el);
   });
   detail.append(row);
  }
  var seasons=isUASerials(selected)?uaSeasons():(stream&&stream.seasons&&stream.seasons.length?stream.seasons:seasonList(selected));
  if(selected.media_type==='movie'||(!selected.external_source&&category==='films'))seasons=[];
  var bySeason={};
  seasons.forEach(function(se){bySeason[se.number]=se;});
  if(seasons.length){
   if(!selectedSeason||!bySeason[selectedSeason]){
    selectedSeason=episodeNumber(stream&&stream.data&&stream.data.current&&stream.data.current.season)||seasons[0].number;
    if(!bySeason[selectedSeason])selectedSeason=seasons[0].number;
   }
   var chosenSeason=bySeason[selectedSeason],eps=chosenSeason.episodes;
   if(!selectedEpisode||!eps.some(function(e){return e.number===selectedEpisode;})){
    selectedEpisode=episodeNumber(stream&&stream.data&&stream.data.current&&stream.data.current.episode)||(eps[0]&&eps[0].number)||0;
    if(!eps.some(function(e){return e.number===selectedEpisode;}))selectedEpisode=(eps[0]&&eps[0].number)||0;
   }
  }
  var premiere=stream&&stream.premiere;
  if(premiere)info.append($('<div class="uas133-premiere"></div>').text('Анонс · Прем’єра — '+premiere));
  var watched=seasons.length?null:watchGet(selected,0,0);
  var saved=selected.url&&laterHas(selected);
  posterMarks(image,saved,watched&&watched.done);
  if(watched)info.append(watchBar(watched));
  var playLabel=uaBrowserFallback()?'Відкрити на UA Serials':watched&&!watched.done&&watched.pos?'Продовжити з '+watchTime(watched.pos):'Дивитися';
  if(!premiere)addDetailControl('play',playLabel,function(){
   if(seasons.length)startPlayback(true);
   else playSelected();
  });
  if(selected.url){
   addDetailControl('later',saved?'Прибрати зі списку':'Переглянути пізніше',function(){
    if(selected&&laterToggle(selected))renderDetails();
   },saved);
  }
  if(!premiere&&!seasons.length){
   addDetailControl('watched',watched&&watched.done?'Зняти позначку':'Позначити переглянутим',function(){
    if(watched&&watched.done){
     var all=watchRead(true);delete all[watchKey(selected,0,0)];
     try{localStorage.setItem(watchStoreKey,JSON.stringify(all));}catch(e){}
    }else watchSave(selected,0,0,watched?watched.pos:0,watched?watched.dur:0,true);
    renderDetails();
   },!!(watched&&watched.done));
   if(watched&&!uaBrowserFallback())addDetailControl('restart','Дивитися спочатку',function(){startPlayback(false,true);});
  }
  if(isUASerials(selected)&&!uaCatalog&&Array.isArray(selected.uaAudioNames)&&selected.uaAudioNames.length){
   if(selected.uaAudioNames.indexOf(selectedVoice)<0)selectedVoice=selected.uaAudioNames[0];
   addDetailControl('audio','Озвучення: '+selectedVoice,function(){
    selectOptions('Озвучення (відтворення недоступне)',selected.uaAudioNames.map(function(name){return {title:name,value:name,selected:name===selectedVoice};}),function(name){selectedVoice=name;renderDetails();});
   });
  }
  if(isUASerials(selected)&&uaCatalog){
   var entry=uaCatalog.episodes.filter(function(e){return Number(e.season)===selectedSeason&&Number(e.number)===selectedEpisode;})[0];
   if(entry&&entry.voices.length>1)addDetailControl('audio','Озвучення: '+(selectedVoice||'Обрати'),function(){
    selectOptions('Озвучення',entry.voices.map(function(v){return {title:v.name,value:v.name};}),function(voice){
     if(detailLoading||voice===selectedVoice)return;
     if(!entry.voices.some(function(v){return v.name===voice;}))return;
     selectedVoice=voice;
     // Switch only the already loaded catalog; no quality probe on selection.
     ++detailRequest;
     try{setUaStream();renderDetails();}catch(e){detailError=e.message;renderDetails();}
    });
   });
  }
  if(externalCandidates.length>1)addDetailControl('source','Джерело відео',function(){
   selectOptions('Джерело відео',externalCandidates.map(function(candidate,index){return {title:'Варіант '+(index+1),value:index};}),function(index){
    stream={url:externalCandidates[index].url,data:{},seasons:[]};++detailRequest;renderDetails();
   });
  });
  addDetailControl('back','До каталогу',closeDetails);
  detailControls.push(description[0]);
  castCursor=Math.min(castCursor,Math.max(0,castControls.length-1));
  detailControls=detailControls.concat(castControls);
  if(seasons.length){
   var fallbackImage=selected.backdrop_path||selected.background_image||selected.img||posterUrl(selected);
   seasons.forEach(function(se,rowIndex){
    detail.append($('<div class="uas133-heading"></div>').text('Сезон '+se.number));
    var track=$('<div class="uas133-episode-track"></div>');
    episodeRows[rowIndex]=[];
    se.episodes.forEach(function(ep,colIndex){
     var raw=ep.raw||{};
     var thumbnail=raw.still_path||raw.still||raw.thumbnail||raw.thumb||raw.image||raw.poster||raw.img||raw.backdrop||fallbackImage;
     var url=thumbnail?posterUrl({poster:thumbnail}):'';
     if(!url&&thumbnail)url=absolute(thumbnail);
     var card=$('<div class="uas133-episode selector"></div>');
     if(se.number===selectedSeason&&ep.number===selectedEpisode)card.addClass('uas133-episode-active');
     var pic=$('<div class="uas133-episode-image"></div>');
     if(url)pic.css('background-image','url("'+url.replace(/"/g,'%22')+'")');
     else pic.append($('<div class="uas133-episode-placeholder"></div>').text('▶'));
     card.append(pic,$('<div class="uas133-episode-name"></div>').text(raw.title||('Серія '+ep.number)));
     card.append(watchBar(watchGet(selected,se.number,ep.number)));
     card.attr('data-episode-row',rowIndex).attr('data-episode-col',colIndex);
     card.on('hover:enter',function(){
      selectedSeason=se.number;selectedEpisode=ep.number;selectedVoice='';
      episodeRowCursor=rowIndex;episodeColCursor=colIndex;startPlayback(true);
     });
     card.on('hover:focus',function(){
      zone='detail';detailCursor=detailControls.indexOf(card[0]);
      episodeRowCursor=rowIndex;episodeColCursor=colIndex;revealDetailCard(card[0]);
     });
     track.append(card);episodeRows[rowIndex].push(detailControls.length);
     detailControls.push(card[0]);
    });
    detail.append(track);
   });
  }
  if(previousKey){
   detailCursor=0;
   detailControls.slice(0,actionCount).forEach(function(node,n){if(node.getAttribute('data-action')===previousKey)detailCursor=n;});
  }else if(previous&&previous.hasAttribute('data-episode-row')){
   var oldRow=episodeRows[episodeRowCursor];
   if(oldRow&&oldRow.length)detailCursor=oldRow[Math.min(episodeColCursor,oldRow.length-1)];
  }else if(previous&&previous.hasAttribute('data-cast-index')&&castControls.length){
   detailCursor=actionCount+1+castCursor;
  }else if(previous)detailCursor=actionCount;
  detail.append($('<div class="uas133-stream-status"></div>').text(detailError?'Помилка: '+detailError:stream&&stream.blocked?stream.blocked:detailLoading?'Завантаження відео…':stream?'':'Завантаження потоку…'));
  try{scroll.minus(false);Lampa.Layer.update();}catch(e){}
  if(started&&active())setTimeout(function(){if(!detailModalOpen&&controllerName()==='content')restoreFocus();},70);
 }
 var cardTimer=null,castTimer=null,afterLookup=null,lookingUp=null;
 function queueCardInfo(it,el){
  clearTimeout(cardTimer);
  if(!it||it.media_type==='person'||!/^https:\/\/(?:www\.)?(?:uafix\.net|uaserials\.com)\//i.test(it.url)||(it.rating&&it.year)||tmdbStopped)return;
  function current(){
   return started&&!destroyed&&active()&&view==='catalog'&&zone==='tiles'&&
    visibleItems[cursor]===it&&tiles[cursor]===el[0]&&!loading&&!detailModalOpen;
  }
  function update(){
   if(!destroyed&&tiles.indexOf(el[0])>=0)el.find('.uas133-meta').text(metadata(it));
  }
  function stop(){tmdbBusy=false;tmdbStopped=true;afterLookup=null;lookingUp=null;}
  function lookup(){
   if(!current()||tmdbStopped||!Lampa.TMDB||!Lampa.TMDB.api||!Lampa.TMDB.key)return;
   if(controllerName()!=='content')return;
   enrichCards([it]);update();
   var key=cardKey(it);
   if((it.year&&it.rating)||focusAttempts[key]||focusCount>=12)return;
   var wait=5000-(Date.now()-tmdbLast);
   if(tmdbBusy&&wait<=0)return;
   if(wait>0){cardTimer=setTimeout(lookup,wait);return;}
   var name=String(it.original_title||it.title||'').trim(),type=it.media_type==='tv'?'tv':'movie';
   if(!name)return;
   try{
    var apiKey=Lampa.TMDB.key();
    if(!apiKey)return;
    var url=Lampa.TMDB.api('search/'+type+'?query='+encodeURIComponent(name)+'&api_key='+encodeURIComponent(apiKey)+'&language=uk-UA');
    var req=new Lampa.Reguest();req.timeout(10000);
    lookingUp=key;focusAttempts[key]=true;focusCount++;tmdbBusy=true;tmdbLast=Date.now();
    req.silent(url,function(raw){
     tmdbBusy=false;
     try{
      var data=typeof raw==='string'?JSON.parse(raw):raw;
      if(!data||!Array.isArray(data.results)||data.success===false||data.status===403||data.status===429)return stop();
      if(data.total_pages>1||data.total_results>data.results.length)return;
      var matches=data.results.filter(function(m){
       var y=Number(String(m.release_date||m.first_air_date||'').slice(0,4));
       var names=[m.title,m.name,m.original_title,m.original_name].map(cardName);
       if(!y||it.year&&Number(it.year)!==y||names.indexOf(cardName(name))<0)return false;
       return it.year||data.total_results===1||it.original_title&&names.indexOf(cardName(it.title))>=0;
      });
      if(matches.length!==1)return;
      fillFromMovie(it,matches[0]);rememberCard(it,matches[0]);update();
     }catch(e){stop();}
     finally{
      var resume=afterLookup;afterLookup=null;lookingUp=null;
      if(resume&&!tmdbStopped)resume();
     }
    },stop);
   }catch(e){stop();}
  }
  cardTimer=setTimeout(lookup,1600);
 }
 function certificationLabel(data,type){
  var group=type==='movie'?data.release_dates:data.content_ratings;
  if(!group||!Array.isArray(group.results))return '';
  var regions=['UA','US'];
  for(var i=0;i<regions.length;i++){
   var country=regions[i];
   var row=group.results.filter(function(r){return r&&r.iso_3166_1===country;})[0];
   if(!row)continue;
   var releases=type==='tv'?[row]:Array.isArray(row.release_dates)?row.release_dates.slice():[];
   releases.sort(function(a,b){return Number(b&&b.type===3)-Number(a&&a.type===3);});
   for(var j=0;j<releases.length;j++){
    var record=releases[j];
    if(!record)continue;
    var label=ageLimitOf({certification:type==='tv'?record.rating:record.certification});
    if(label)return label;
   }
  }
  return '';
 }
 function enrichUaCast(it,token){
  if(!isUASerials(it))return;
  clearTimeout(castTimer);
  var key='uas_tmdb_cast_v1',cache={};
  try{cache=JSON.parse(localStorage.getItem(key)||'{}')||{};}catch(e){}
  function current(){return !destroyed&&selected===it&&view==='detail'&&token===detailRequest;}
  function apply(cast){if(!current()||!cast.length)return;it.cast=cast;renderDetails();}
  var type=it.media_type==='tv'?'tv':'movie',name=it.original_title||titleOf(it),year=yearOf(it);
  var id=castMovieId(it,type,year),saved=cache[it.url];
  var flix=/^https:\/\/(?:www\.)?uafix\.(cc|net)\//i.test(it.url);
  var needAge=/^https:\/\/(?:www\.)?uaserials\.com\//i.test(it.url)&&!ageLimitOf(it);
  function applyAge(label){
   if(!needAge||!label||!current()||ageLimitOf(it))return;
   it.uaTmdbAge=label;
  }
  function applyPlot(text){
   if(!flix||!current()||it.overview||typeof text!=='string'||!text.trim())return;
   it.overview=text.trim();
   detail.find('.uas133-detail-summary').first().text(it.overview);
  }
  function applyGenres(ids){
   if(!current()||!Array.isArray(ids)||!ids.length||detailGenres(it))return;
   it.genre_ids=ids;
   detail.find('.uas133-genres').first().text(detailGenres(it));
  }
  if(id){var savedInfo=readTitleInfo()[cardKey(it)];if(savedInfo&&String(savedInfo.castId)===String(id)&&savedInfo.castType===type&&(!year||year===savedInfo.year)){applyPlot(savedInfo.plot);applyGenres(savedInfo.genreIds);}}
  if(saved&&Date.now()-saved.at<2592000000&&(!saved.type||saved.type===type)&&(!id||!saved.id||String(saved.id)===String(id))&&(!year||!saved.year||year===saved.year)){
   applyAge(saved.ageLabel);applyGenres(saved.genreIds);applyPlot(saved.plot);apply(saved.cast||[]);
   if(!needAge||saved.ageChecked){if(saved.ageLabel&&!(saved.cast||[]).length)renderDetails();return;}
   // Reuse a valid legacy cast ID for the one-time metadata refresh.
   if(!id&&validMovieId(saved.id)&&saved.type===type)id=saved.id;
  }
  if(!current()||tmdbStopped||!Lampa.TMDB||typeof Lampa.TMDB.api!=='function'||typeof Lampa.TMDB.key!=='function')return;
  function resume(){if(current())enrichUaCast(it,token);}
  if(tmdbBusy){if(lookingUp===cardKey(it))afterLookup=resume;return;}
  var wait=5000-(Date.now()-tmdbLast);
  if(wait>0){if(id||needAge)castTimer=setTimeout(resume,wait);return;}
  function norm(v){return String(v||'').toLowerCase().replace(/[^a-z0-9а-яіїєґ]+/gi,' ').trim();}
  if(!id&&!name)return;
  tmdbBusy=true;tmdbLast=Date.now();
  function stop(){tmdbBusy=false;tmdbStopped=true;}
  function get(path,cb){
   try{var req=new Lampa.Reguest();req.timeout(10000);req.silent(Lampa.TMDB.api(path+(path.indexOf('?')<0?'?':'&')+'api_key='+encodeURIComponent(Lampa.TMDB.key())+'&language=uk-UA'),function(raw){
    try{
     var data=typeof raw==='string'?JSON.parse(raw):raw;
     if(!data||data.success===false||Number(data.status)===403||Number(data.status)===429)return stop();
     cb(data);
    }catch(e){stop();}
   },stop);}catch(e){stop();}
  }
  function credits(id){
   if(!current()){tmdbBusy=false;return;}
   var path=type+'/'+id+(needAge?'?append_to_response=credits,'+(type==='movie'?'release_dates':'content_ratings'):'/credits');
   get(path,function(data){
    tmdbBusy=false;
    if(!current()||data.id&&String(data.id)!==String(id))return;
    var ageLabel=needAge?certificationLabel(data,type):'';
    applyAge(ageLabel);
    var people=data.credits||data;
    var cast=(Array.isArray(people.cast)?people.cast:[]).slice(0,20).map(function(p){return {name:p.name,character:p.character,profile_path:p.profile_path};});
    if(!cast.length&&!ageLabel)return;
    cache[it.url]={at:Date.now(),ageChecked:needAge,ageLabel:ageLabel,cast:cast,id:id,type:type,year:yearOf(it),genreIds:it.genre_ids,plot:flix?it.overview:undefined};
    Object.keys(cache).sort(function(a,b){return cache[b].at-cache[a].at;}).slice(100).forEach(function(k){delete cache[k];});
    try{localStorage.setItem(key,JSON.stringify(cache));}catch(e){}
    if(cast.length)apply(cast);else renderDetails();
   });
  }
  if(id)return credits(id);
  get('search/'+type+'?query='+encodeURIComponent(name),function(data){
   var matches=(data&&Array.isArray(data.results)?data.results:[]).filter(function(p){
    var y=Number(String(p.release_date||p.first_air_date||'').slice(0,4));
    return [p.title,p.name,p.original_title,p.original_name].some(function(n){return norm(n)===norm(name);})&&(!year||y===Number(year));
   });
   if(!current()||matches.length!==1||!validMovieId(matches[0].id)){tmdbBusy=false;return;}
   if(data.total_results===1){
    applyGenres(matches[0].genre_ids);applyPlot(matches[0].overview);
    fillFromMovie(it,matches[0]);
    rememberCard(it,matches[0]);
    detail.find('.uas133-meta').first().text(metadata(it));
   }
   credits(matches[0].id);
  });
 }
 function leaveHiddenTitle(){
  detailLoading=false;
  closeDetails();
  draw(true);
 }
 function applyDetailInfo(it,metadata){
  ['overview','year','rating','cast','genres'].forEach(function(key){
   if(metadata[key]&&(!Array.isArray(metadata[key])||metadata[key].length))it[key]=metadata[key];
  });
  var age=ageLimitOf(metadata);
  if(age)it.age_rating=age;
 }
 function openDetails(it){
  if(!visibleTitle(it)){draw(true);return;}
  if(!availableItem(it))return note('UA Kino тимчасово вимкнено');
  clearTimeout(cardTimer);clearTimeout(castTimer);afterLookup=null;
  detailModalOpen=false;uaCatalog=null;detailLoading=false;detailError='';externalCandidates=[];
  if(isUASerials(it)){var fields=uaCardFields(it.title||it.name,false);if(fields.title)it.title=fields.title;if(fields.original&&!it.original_title)it.original_title=fields.original;if(fields.year&&!it.year)it.year=fields.year;if(fields.rating&&!it.rating)it.rating=fields.rating;}
  detailControls=[];actionCursor=0;castCursor=0;plotExpanded=false;
  if(/uafix\.(cc|net)\//i.test(it.url)&&/^(дивитися|дивитись|переглянути|смотреть).*онлайн/i.test(it.overview||''))it.overview='';
  selected=it;stream=null;selectedSeason=0;selectedEpisode=0;selectedVoice='';episodeRowCursor=0;episodeColCursor=0;detailCursor=0;
  view='detail';zone='detail';filterBar.hide();statusBar.hide();body.hide();detail.show();
  try{scroll.reset();}catch(e){}
  renderDetails();
  try{
   scroll.minus(false);Lampa.Layer.update();
   if(detailControls[0]&&scroll.immediate)scroll.immediate($(detailControls[0]),false);
  }catch(e){}
  var token=++detailRequest;
  if(isUASerials(it)){
   detailLoading=true;renderDetails();
   window.UASerialsTortuga.catalog(it.url).then(function(data){
    if(destroyed||token!==detailRequest||view!=='detail'||selected!==it)return;
    uaCatalog=data;var metadata=data.metadata||{};applyDetailInfo(it,metadata);detailLoading=false;setUaStream();renderDetails();enrichUaCast(it,token);
   }).catch(function(error){
    if(destroyed||token!==detailRequest||view!=='detail'||selected!==it)return;
    if(hideDeniedTitle(it,error)){leaveHiddenTitle();return;}
    var metadata=error.metadata||{};applyDetailInfo(it,metadata);
    if(error.premiere){
     stream={premiere:error.premiere,blocked:'Відео ще недоступне'};
     detailLoading=false;detailError='';renderDetails();enrichUaCast(it,token);return;
    }
    it.uaAudioNames=Array.isArray(error.audioNames)?error.audioNames.slice(0,30):[];detailLoading=false;detailError=error.message;renderDetails();enrichUaCast(it,token);
   });
   return;
  }
  if(it.external_source){
   detailLoading=true;renderDetails();
   externalStreams(it.url).then(function(data){
    if(destroyed||token!==detailRequest||view!=='detail'||selected!==it)return;
    detailLoading=false;
    if(!data.streams.length){detailError='Відео цього джерела поки недоступне';renderDetails();return;}
    externalCandidates=data.streams;stream={url:defaultStreamUrl(data.streams),data:{},seasons:[]};renderDetails();
   }).catch(function(error){
    if(destroyed||token!==detailRequest||view!=='detail'||selected!==it)return;
    detailLoading=false;detailError=error.message;renderDetails();
   });
   return;
  }
  resolveStream(it).then(function(s){
   if(destroyed||token!==detailRequest||view!=='detail')return;
   stream=s;renderDetails();
  }).catch(function(e){
   if(token===detailRequest&&view==='detail')detail.find('.uas133-stream-status').text('Помилка: '+e.message);
  });
 }
 function closeDetails(){
  if(selected){
   rememberCard(selected);
   var pos=visibleItems.indexOf(selected);
   if(pos>=0&&tiles[pos])$(tiles[pos]).find('.uas133-meta').text(metadata(selected));
  }
  clearTimeout(castTimer);afterLookup=null;
  detailModalOpen=false;detailRequest++;
  uaCatalog=null;stream=null;
  view='catalog';
  zone='tiles';
  selected=null;
  detail.hide();
  if(category==='watch_later'){
   ratingOrder=null;allItems=laterItems();
   draw(true);
  }else if(category==='watch_continue'){
   var history=watchRead();
   ratingOrder=null;allItems=allItems.filter(function(it){
    var prefix=watchKey(it,0,0).replace(/:0:0$/,'')+':';
    return Object.keys(history).some(function(k){return k.indexOf(prefix)===0&&!history[k].done;});
   });
   draw(true);
  }else if(pos>=0&&tiles[pos]){
   updateCardStatus($(tiles[pos]),visibleItems[pos],posterState());
  }
  filterBar.show();
  statusBar.show();
  body.show();
  // Lampa can leave the controller on head/menu after a detail or Select dialog.
  // Restore both the content controller and the previously selected tile.
  setTimeout(function(){
   if(!active())return;
   try{Lampa.Controller.toggle('content');}catch(e){log('Controller restore:',e.message);}
   // Recalculate viewport after hiding details: Lampa.Scroll uses
   // translate3d and needs Layer sizing before scrolling to focused row.
   try{scroll.minus(false);}catch(e){}
   try{Lampa.Layer.update();}catch(e){}
   if(tiles.length)focusTile(cursor);
   else focusFilter(filterCursor);
   setTimeout(function(){
    if(!active()||view!=='catalog')return;
    try{Lampa.Layer.update();}catch(e){}
    var el=zone==='tiles'?tiles[cursor]:filters[filterCursor];
    if(el)try{scroll.update($(el),true);}catch(e){}
   },100);
  },120);
 }
 this.create=function(){
  root=$('<div class="uas133-page"></div>');
  scroll=new Lampa.Scroll({mask:true,over:true,step:250});
  filterBar=$('<div class="uas133-filters"></div>');
  statusBar=$('<div class="uas133-status"></div>');
  body=$('<div class="uas133-body"></div>');
  detail=$('<div class="uas133-detail"></div>').hide();
  scroll.append(filterBar);scroll.append(statusBar);scroll.append(body);scroll.append(detail);
  root.append(scroll.render());
  // Required for Lampa.Layer to calculate the scroll viewport height.
  scroll.minus(false);
  renderFilters();loadNext();
 };
 this.start=function(){
  started=true;
  if(view==='catalog'&&drawnRevision!==hiddenRevision)draw(true);
  if(view==='catalog'&&visibleItems.length&&/^ext_(?:uaserials|uafix)/.test(category)){
   enrichCards(visibleItems).forEach(function(it,i){
    if(tiles[i]&&it.media_type!=='person')$(tiles[i]).find('.uas133-meta').text(metadata(it));
   });
  }
  Lampa.Controller.add('content',{
   toggle:function(){if(active())restoreFocus();},
   up:function(){move('up');},down:function(){move('down');},
   left:function(){move('left');},right:function(){move('right');},
   enter:function(){
    if(!active())return;
    var el=view==='detail'?detailControls[detailCursor]:(zone==='filters'?filters[filterCursor]:tiles[cursor]);
    if(el)$(el).trigger('hover:enter');
   },
   back:function(){if(view==='detail')closeDetails();else{started=false;Lampa.Activity.backward();}}
  });
  Lampa.Controller.toggle('content');
 };
 this.pause=function(){started=false;};
 this.stop=function(){started=false;};
 this.render=function(){return root;};
 this.destroy=function(){clearTimeout(cardTimer);clearTimeout(castTimer);afterLookup=null;destroyed=true;started=false;requestId++;detailRequest++;try{scroll.destroy();}catch(e){}if(root)root.remove();};
}
function show(query,cat,title){
 Lampa.Activity.push({url:'',title:title||'UA Search',component:COMPONENT,query:query||'',cat:cat||'new',page:1});
}


var EXTERNAL_SOURCES={
 uaserials:{name:'UASerials · Фільми',url:'https://uaserials.com/films/'},
 uaserials_fcartoon:{name:'UA Serials · Мультфільми',url:'https://uaserials.com/fcartoon/',mediaType:'movie',linkedPages:true},
 uaserials_cartoons:{name:'UA Serials · Мультсеріали',url:'https://uaserials.com/cartoons/',mediaType:'tv',linkedPages:true},
 uaserials_series:{name:'UASerials · Серіали',url:'https://uaserials.com/series/'},
 cikava:{name:'Цікава Ідея',url:'https://cikava-ideya.top/'},
 uafix:{name:'UAFLIX · Фільми',catalog:'https://uafix.net/film/',url:'https://uafix.net/films/',linkedPages:true},
 uafix_series:{name:'UAFLIX · Серіали',url:'https://uafix.net/serials/',linkedPages:true},
 uafix_cartoons:{name:'UAFLIX · Мультфільми',url:'https://uafix.net/cartoons/',mediaType:'movie',linkedPages:true},
 uafix_animated_series:{name:'UAFLIX · Мультсеріали',catalog:'https://uafix.net/serials/multseial/',url:'https://uafix.net/serials/',mediaType:'tv',linkedPages:true}
};
// Only use metadata already available on this device or in the current response.
var titleInfoCache=null,titleInfoKey='ua_card_info_v1';
function readTitleInfo(){
 if(titleInfoCache)return titleInfoCache;
 try{titleInfoCache=JSON.parse(localStorage.getItem(titleInfoKey)||'{}');}catch(e){}
 if(!titleInfoCache||typeof titleInfoCache!=='object'||Array.isArray(titleInfoCache))titleInfoCache={};
 return titleInfoCache;
}
function cardKey(it){
 var url=String(it.url||'').split(/[?#]/)[0].replace(/\/$/,'');
 var id=url.match(/^https:\/\/(?:www\.)?uaserials\.com\/(\d+)-[^/]+\.html$/i);
 return id?'https://uaserials.com/'+id[1]:url;
}
function fillCard(it,info){
 if(!info)return;
 var y=Number(info.year),r=Number(String(info.rating||'').replace(',','.'));
 if(!it.year&&y>=1888&&y<=2100&&y%1===0)it.year=y;
 if(!it.rating&&r>0&&r<=10)it.rating=r;
 if(!it.age_rating&&info.age_rating!=null)it.age_rating=String(info.age_rating);
}
// Do not assign it.tmdb_id: changing that field changes the playback history key.
function validMovieId(id){return /^[1-9]\d*$/.test(String(id||''));}
function castMovieId(it,type,year){
 if(validMovieId(it.tmdb_id))return it.tmdb_id;
 var row=readTitleInfo()[cardKey(it)];
 if(!row||!validMovieId(row.castId)||!row.castAt||row.castType!==type||Date.now()-row.castAt>=2592000000)return null;
 if(year&&row.year&&year!==row.year)return null;
 return row.castId;
}
function rememberCard(it,match){rememberPage([it],match);}
function rememberPage(items,match){
 var cache=readTitleInfo(),changed=false;
 items.forEach(function(it){
 if(it.media_type==='person')return;
 var key=cardKey(it);
 if(!/^https:\/\/(?:www\.)?(?:uaserials\.com|uafix\.net)\//i.test(key)||(!it.year&&!it.rating&&!it.age_rating))return;
 var entry={time:Date.now()};
 fillCard(entry,it);
 if(!entry.year&&!entry.rating&&!entry.age_rating)return;
 var prev=cache[key];
 if(prev&&entry.time-prev.time<2592000000&&(!entry.year||!prev.year||entry.year===prev.year)){
  fillCard(entry,prev);
  if(prev.castId&&Date.now()-prev.castAt<2592000000){
   entry.castId=prev.castId;entry.castType=prev.castType;entry.castAt=prev.castAt;entry.plot=prev.plot;entry.genreIds=prev.genreIds;
  }
 }
 if(match&&validMovieId(match.id)){
  var type=it.media_type==='tv'?'tv':'movie';
  var y=Number(String(match.release_date||match.first_air_date||'').slice(0,4));
  if(y===entry.year&&(!match.media_type||match.media_type===type)){
   entry.castId=match.id;entry.castType=type;entry.castAt=entry.time;
   entry.genreIds=match.genre_ids;
   entry.plot=/uafix\.net\//i.test(key)&&typeof match.overview==='string'?match.overview.trim():undefined;
  }
 }
 if(prev&&entry.time-prev.time<2592000000&&prev.year===entry.year&&prev.rating===entry.rating&&prev.age_rating===entry.age_rating&&prev.castAt===entry.castAt&&prev.castId===entry.castId&&prev.castType===entry.castType&&prev.plot===entry.plot&&String(prev.genreIds)===String(entry.genreIds))return;
 cache[key]=entry;changed=true;
 });
 if(!changed)return;
 Object.keys(cache).sort(function(a,b){return (cache[b]||{}).time-(cache[a]||{}).time;}).slice(400).forEach(function(k){delete cache[k];});
 try{localStorage.setItem(titleInfoKey,JSON.stringify(cache));}catch(e){}
}
function cardName(s){return String(s||'').trim().toLowerCase().replace(/[’‘]/g,"'").replace(/\s+/g,' ');}
// Reuse only public TMDB catalog rows Lampa has already downloaded.
var localMovies=[];
var tmdbBusy=false,tmdbLast=0,tmdbStopped=false,focusAttempts=Object.create(null),focusCount=0;
function collectMovieRows(event){
 try{
  if(!event||!event.params||!/^https:\/\/api\.themoviedb\.org\/3\/(?:movie|tv|discover|trending|search)\//.test(event.params.url))return;
  var rows=event.data&&event.data.results;
  if(!Array.isArray(rows))return;
  rows.slice(0,40).forEach(function(row){
   if(!row||!row.id||(!row.release_date&&!row.first_air_date)||(!row.title&&!row.name))return;
   localMovies.push({id:row.id,title:row.title,name:row.name,original_title:row.original_title,original_name:row.original_name,
    release_date:row.release_date,first_air_date:row.first_air_date,vote_average:row.vote_average});
  });
  if(localMovies.length>600)localMovies.splice(0,localMovies.length-600);
 }catch(ignore){}
}
function enrichCards(items){
 var cache=readTitleInfo(),local=[],history={};
 try{local=Lampa.Storage.get('favorite','{}').card||[];}catch(e){}
 if(!Array.isArray(local))local=[];
 local=local.concat(localMovies);
 if(typeof watchRead==='function'){
  var rows=watchRead();
  Object.keys(rows).forEach(function(k){
   var it=rows[k]&&rows[k].item;
   if(it&&it.url)history[cardKey(it)]=it;
  });
 }
 items.forEach(function(it){
  if(it.media_type==='person'||!/^https:\/\/(?:www\.)?(?:uaserials\.com|uafix\.net)\//i.test(it.url))return;
  var key=cardKey(it),saved=cache[key]||cache[String(it.url||'').split(/[?#]/)[0]];
  if(saved&&Date.now()-saved.time<2592000000)fillCard(it,saved);
  fillCard(it,history[key]);
  if(it.year&&it.rating)return;
  var name=cardName(it.title),orig=cardName(it.original_title);
  if(!name||(!it.year&&!orig))return;
  var matches=local.filter(function(c){
   if(!c||typeof c!=='object')return false;
   var type=c.media_type||(c.first_air_date?'tv':c.release_date?'movie':'');
   if(type!==it.media_type||cardName(c.title||c.name)!==name)return false;
   if(orig&&cardName(c.original_title||c.original_name)!==orig)return false;
   return !it.year||Number(String(c.release_date||c.first_air_date||'').slice(0,4))===Number(it.year);
  });
  if(matches.length===1||matches.length&&matches[0].id&&matches.every(function(m){return m.id===matches[0].id;}))fillFromMovie(it,matches[matches.length-1]);
 });
 return items;
}
function fillFromMovie(it,movie){
 fillCard(it,{year:String(movie.release_date||movie.first_air_date||'').slice(0,4),rating:movie.vote_average});
}
function cardFieldsFromDom(fields,card,a,img){
 function read(attr,selector){
  var value=card.getAttribute&&card.getAttribute(attr)||a.getAttribute(attr)||img.getAttribute(attr);
  var node=card.querySelector(selector);
  if(!value&&node&&node!==img)value=node.getAttribute(attr)||node.getAttribute('content')||node.getAttribute('datetime')||node.textContent;
  return String(value||'').trim();
 }
 var age=read('data-age','.age,.age-rating,.age-limit,.th-age,.short-age,[data-age],[itemprop="contentRating"]');
 if(age)fields.age_rating=age;
 var y=read('data-year','[data-year],[itemprop="datePublished"],.th-year,.short-year,.short-date,.vi-year,.year,time[datetime]');
 if(!y)y=read('data-release-year','[data-release-year],.th-date,.short-info-year,.poster-year');
 var m=y.match(/\b(?:19|20)\d{2}\b/)||String(a.getAttribute('title')||img.getAttribute('alt')||'').match(/\(((?:19|20)\d{2})\)\s*$/);
 var r=read('data-imdb','.short-rate-imdb span,.short-rate-imdb,[data-imdb],.imdb,[itemprop="ratingValue"],.th-rating,.short-rating,.vi-rating');
 r=r||read('data-imdb-rating','[data-imdb-rating],.th-rate-imdb,.rating-imdb,.imdb-rating,.short-imdb')||read('data-rating','[data-rating]');
 if(!m||!r){
  var info=String(card.textContent||'').replace(/\s+/g,' ').trim();
  var pair=info.match(/(?:^|\s)(?:IMDb\s*:?\s*|★\s*)?(\d[.,]\d)\s*[·|/–-]?\s*((?:19|20)\d{2})(?!\d)/i);
  var reverse=info.match(/(?:^|\s)((?:19|20)\d{2})\s*[·|/–-]?\s*(?:IMDb\s*:?\s*|★\s*)?(\d[.,]\d)(?![\d+])/i);
  if(pair||reverse){
   if(!r)r=pair?pair[1]:reverse[2];
   if(!m)m=[pair?pair[2]:reverse[1]];
  }
 }
 var score=r.match(/^(?:IMDb\s*:?\s*|★\s*)?(\d{1,2}(?:[.,]\d+)?)\s*(?:\/\s*10)?$/i);
 fillCard(fields,{year:m&&(m[1]||m[0]),rating:score&&score[1]});
}
var externalLastRequest=0,externalBusy=false,externalStopped={};
var uaListCache={};
var xfLabels={janr:'Жанр',god:'Рік',starna:'Країна',studia:'Студія',default:'Сортування','-janr':'Приховати'};
function xfRead(doc){
 if(!doc.querySelector)return null;
 var fields={};
 Object.keys(xfLabels).forEach(function(key){
  var ul=doc.querySelector('ul.xfsort-ul[data-field="'+key+'"]');
  if(!ul)return;
  var nodes=ul.querySelectorAll('li[data-val]'),choices=[],active='';
  for(var i=0;i<nodes.length&&i<150;i++){
   var li=nodes[i],v=li.getAttribute('data-val'),label=li.textContent.trim();
   if(!label||label.length>65||v.length>65||/[<>\x00-\x1F]/.test(v+label))continue;
   if(li.classList.contains('active'))active=v;
   choices.push({title:v||key==='default'?label:'Усі',value:v});
  }
  if(choices.length)fields[key]={active:active,choices:choices};
 });
 return Object.keys(fields).length?fields:null;
}
function xfMatches(previous,current,change){
 if(!current)return false;
 if(!change&&Object.keys(current).some(function(k){return current[k].active&&!previous[k];}))return false;
 return Object.keys(previous).every(function(key){
  var expected=change&&change.clear?'':change&&change.key===key?change.value:previous[key].active;
  return current[key]&&current[key].active===expected;
 });
}
// A lost sort changes the order only. Never relax a catalog membership filter.
function xfRatingFallback(expected,actual){
 if(!expected.default||expected.default.active!=='rating')return false;
 var other=actual||{};
 return Object.keys(xfLabels).every(function(key){
  if(key==='default')return true;
  return (expected[key]&&expected[key].active||'')===(other[key]&&other[key].active||'');
 });
}
function xfInvalidate(){
 Object.keys(uaListCache).forEach(function(url){
  if(/^https:\/\/uafix\.net\//.test(url))delete uaListCache[url];
 });
}
function uaNextLink(doc,current,root){
 var base=new URL(root),now=new URL(current),links=doc.querySelectorAll('a[rel~="next"], .pagination a[href], .navigation a[href], .pages a[href], a.next[href]');
 function pageNum(u){var m=u.pathname.match(/\/page\/(\d+)\/?$/);return m?Number(m[1]):1;}
 function stem(u){return u.pathname.replace(/\/page\/\d+\/?$/,'').replace(/\/$/,'');}
 for(var i=0;i<links.length;i++){try{var a=links[i],u=new URL(a.getAttribute('href'),current);if(u.origin!==base.origin||u.username||u.password||u.search!==base.search||stem(u)!==stem(base)||pageNum(u)!==pageNum(now)+1)continue;u.hash='';return u.href;}catch(e){}}
 return '';
}
// Discover UAFLIX collections from the current catalog, without probing URLs.
function flixRoot(base,u){
 if(u.origin!==base.origin||u.username||u.password||u.search||u.hash)return false;
 if(base.pathname==='/films/'&&/^\/top-films-(?:19|20)\d{2}\/$/.test(u.pathname))return true;
 return u.pathname.indexOf(base.pathname)===0&&/^[a-z0-9_-]+\/$/i.test(u.pathname.slice(base.pathname.length));
}
function flixCollections(anchors,base,pageUrl){
 var out={genre:[],year:[]},seen={};
 for(var i=0;i<anchors.length;i++){
  var a=anchors[i],label=String(a.textContent||a.getAttribute('title')||'').replace(/\s+/g,' ').trim();
  var year=/^(19|20)\d{2}$/.test(label);
  if(!year&&!/^(комедії|комедійні|фантастика|фентезі|мелодрами та драми|бойовики|жахи|документальні|історичні|детективні|мультсеріали|трилери|драми|пригоди|біографії)$/i.test(label))continue;
  if(a.querySelector('img'))continue;
  try{
   var u=new URL(a.getAttribute('href'),pageUrl);
   if(!flixRoot(base,u)||seen[u.href])continue;
   if(year&&!new RegExp('[-_/]'+label+'/$').test(u.pathname))continue;
   seen[u.href]=true;
   out[year?'year':'genre'].push({title:(u.pathname.indexOf('/top-films-')===0?'Топ ':'')+label,value:u.href});
  }catch(ignore){}
 }
 return out;
}
function uaCopyList(items){var copy=items.slice();copy.xf=items.xf;copy.collections=items.collections;copy.nextUrl=items.nextUrl||'';return copy;}
function uaListInfo(doc,pageUrl){
 var map=Object.create(null);
 function visit(row){
  if(!row||typeof row!=='object')return;
  if(Array.isArray(row)){row.forEach(visit);return;}
  if(row['@graph'])visit(row['@graph']);
  if(row.itemListElement)visit(row.itemListElement);
  if(row.item&&typeof row.item==='object')visit(row.item);
  var href=row.url||row['@id']||row.item;
  if(typeof href!=='string')return;
  var u=new URL(href,pageUrl);
  if(u.hostname!=='uaserials.com'||!/^\/\d+-[^/]+\.html$/.test(u.pathname))return;
  var key=cardKey({url:u.href}),info=map[key]||(map[key]={});
  var rating=row.aggregateRating;
  fillCard(info,{age_rating:row.contentRating,year:String(row.datePublished||'').slice(0,4),rating:rating&&(!rating.bestRating||Number(rating.bestRating)===10)?rating.ratingValue:0});
 }
 var blocks=doc.querySelectorAll('script[type="application/ld+json"]');
 for(var i=0;i<blocks.length;i++){try{visit(JSON.parse(blocks[i].textContent));}catch(ignore){}}
 return map;
}
function uaCardFields(raw,person){
 var title=String(raw||'').replace(/\s+/g,' ').trim(),year=0,rating=0,original='';
 if(!person){
  var m=title.match(/^(?:IMDb\s*)?(10(?:[.,]0)?|[0-9](?:[.,][0-9])?)\s*((?:19|20)\d{2})(?=[^\d]|$)/i);
  if(m){rating=Number(m[1].replace(',','.'));year=Number(m[2]);title=title.slice(m[0].length).trim();}
 }
 // Split only at a glued Cyrillic-to-Latin boundary, not normal mixed-language titles.
 var split=title.match(/^(.+?[А-Яа-яІіЇїЄєҐґ])([A-Z](?:[a-zA-Z]|\s+[A-Z]).*)$/);
 if(split){title=split[1].trim();original=split[2].trim();}
 return {title:title,original:original,year:year,rating:rating};
}
function flixSearchUrl(story){
 return 'https://uafix.net/search.html?do=search&subaction=search&story='+encodeURIComponent(story).replace(/%3A/gi,':');
}
function flixSearchPage(url,story,page){
 try{
  var u=new URL(url),p=u.searchParams;
  if(u.origin!=='https://uafix.net'||u.pathname!=='/search.html'||u.username||u.password||u.hash)return false;
  var ok=true;
  p.forEach(function(v,k){
   if(p.getAll(k).length!==1)ok=false;
   if(k==='full_search'&&v==='0')return;
   if(k==='result_from'&&/^[0-9]{1,5}$/.test(v))return;
   if(!/^(do|subaction|story|search_start|page)$/.test(k))ok=false;
  });
  return ok&&p.get('do')==='search'&&p.get('subaction')==='search'&&p.get('story')===story&&
   p.has('search_start')!==p.has('page')&&(p.get('search_start')||p.get('page'))===String(page);
 }catch(ignore){return false;}
}
function flixNextSearch(doc,anchors,story,page,count){
 if(page>=MAX_PAGES)return '';
 var next=page+1,base=flixSearchUrl(story),numbered=base+'&search_start='+next;
 // Prefer the site's explicit link. Only follow the same term and next page.
 for(var i=0;i<anchors.length;i++){
  var href=anchors[i].getAttribute('href');
  if(!href)continue;
  try{
   var url=new URL(href,base);
   if(flixSearchPage(url.href,story,next))return url.href;
  }catch(ignore){}
 }
 // DLE also renders numeric controls without href. Never evaluate handlers.
 var controls=doc.querySelectorAll('.navigation [onclick],.pagination [onclick],.pages [onclick],#nav-load [onclick],a[href^="javascript:"],[data-page]');
 for(var j=0;j<controls.length;j++){
  var el=controls[j];
  if(!el.closest||!el.closest('.navigation,.pagination,.pages,#nav-load,.pagi-nav,.page-nav'))continue;
  var handler=el.getAttribute('onclick')||el.getAttribute('href')||'';
  var jump=/\b(?:list_submit|search_start)\(\s*['"]?(\d+)['"]?\s*\)/i.exec(handler);
  if(Number(el.getAttribute('data-page'))===next||jump&&Number(jump[1])===next)return numbered;
 }
 // A full search page can lack usable controls. Offer one manual continuation.
 return count===12?numbered:'';
}
function externalList(cat,page,options){
 var src=EXTERNAL_SOURCES[cat.slice(4)];
 if(!src)return Promise.resolve([]);
 var base=new URL(src.url),host=base.hostname,isFlix=host==='uafix.net';
 var story=isFlix&&options&&options.story;
 var root=src.catalog?new URL(src.catalog):base;
 var change=options&&options.change,post=false;
 if(change){
  if(!isFlix||story||page!==1||options.root||!options.xf)return Promise.reject(Error('Невірний запит фільтра'));
  // AndroidJS 1.14.0 serializes objects as JSON. UAFLIX expects a form string.
  if(change.clear)post='xf_sort=clear';
  else{
   var field=options.xf[change.key];
   if(!Object.prototype.hasOwnProperty.call(xfLabels,change.key)||!field||!field.choices.some(function(c){return c.value===change.value;}))return Promise.reject(Error('Невідомий фільтр'));
   post='xf_sort=get&xf_field='+encodeURIComponent(change.key)+'&xf_value='+encodeURIComponent(change.value).replace(/%20/g,'+');
  }
 }
 if(isFlix&&options&&options.root){
  try{root=new URL(options.root);}catch(e){return Promise.reject(Error('Невірна адреса добірки'));}
  if(!flixRoot(base,root))return Promise.reject(Error('Невірна адреса добірки'));
 }
 var pageUrl=page===1?root.href:root.href+'page/'+page+'/';
 if(story){
  pageUrl=flixSearchUrl(story);
  if(page>1){
   if(page>MAX_PAGES||!flixSearchPage(options.url,story,page))return Promise.resolve([]);
   pageUrl=options.url;
  }
 }else if(src.linkedPages&&page>1){
  if(!options||!options.url||page>MAX_PAGES||[pageUrl,pageUrl.slice(0,-1)].indexOf(options.url)<0)return Promise.resolve([]);
  pageUrl=options.url;
 }
 if(!src.linkedPages&&options&&host==='uaserials.com'&&options.url){pageUrl=options.url;}

 if(externalStopped[host])return Promise.reject(Error('Джерело призупинено після помилки або блокування. Не повторюйте запити.'));
 if(!post&&uaListCache[pageUrl]&&Date.now()-uaListCache[pageUrl].at<300000){
  var cachedPage=uaListCache[pageUrl].items;
  if(!options||!options.xf||xfMatches(options.xf,cachedPage.xf))return Promise.resolve(enrichCards(uaCopyList(cachedPage)));
 }
 if(externalBusy||Date.now()-externalLastRequest<5000)return Promise.reject(Error('Зачекайте щонайменше 5 секунд перед наступною сторінкою'));
 if(post)xfInvalidate();
 externalBusy=true;externalLastRequest=Date.now();
 return new Promise(function(resolve,reject){
  var done=false;
  var timer=setTimeout(function(){finish(Error('Таймаут джерела'));},16000);
  function finish(err,items){
   if(done)return;done=true;clearTimeout(timer);externalBusy=false;
   if(err){if(!err.filterMismatch)externalStopped[host]=true;reject(err);}else if(items.localRatingSort){resolve(items);}else {if(Object.keys(uaListCache).length>=40)uaListCache={};uaListCache[pageUrl]={at:Date.now(),items:uaCopyList(items)};resolve(items);}
  }
  try{
   var req=new Lampa.Reguest();
   if(typeof req.native!=='function')return finish(Error('Native HTTP недоступний'));
   req.native(pageUrl,function(raw){
    try{
     var html=typeof raw==='string'?raw:(raw&&typeof raw.data==='string'?raw.data:JSON.stringify(raw||''));
     if(src.linkedPages&&(/^(?:401|403|429)$/.test(String(raw&&(raw.status||raw.statusCode)))||/^(?:\s|<[^>]*>)*(?:401\b|403\b|429\b|forbidden\b)/i.test(html)))return finish(Error('Джерело обмежило доступ. Запити зупинено.'));
     if(/network.{0,30}ban|your (?:ip|network).{0,40}block|access denied|too many requests|cf-chl|just a moment|мереж.{0,30}(?:заблок|бан)/i.test(html))return finish(Error('Джерело повідомило про блокування; запити зупинено'));
     var doc=new DOMParser().parseFromString(String(html),'text/html');
     var anchors=doc.querySelectorAll('a[href]'),items=[],seen={};
     var uaInfo=host==='uaserials.com'?uaListInfo(doc,pageUrl):null;
     if(isFlix&&!story&&!(options&&options.root)){
      items.xf=xfRead(doc);
      var mismatchXF=options&&options.xf&&!xfMatches(options.xf,items.xf,change);
      if(page>1&&mismatchXF&&xfRatingFallback(options.xf,items.xf)){
       items.localRatingSort=true;
      }else if(mismatchXF){
       xfInvalidate();
       if(!items.xf||page>1){
        var mismatch=Error('UAFLIX не підтвердив фільтри. Відкрийте каталог знову');
        mismatch.filterMismatch=true;
        return finish(mismatch);
       }
       items.xfNotice='UAFLIX змінив вибір. Показано фактичні фільтри сайту';
      }
      if(page===1&&!items.xf)items.collections=flixCollections(anchors,base,pageUrl);
     }
     for(var i=0;i<anchors.length;i++){
      var a=anchors[i],img=a.querySelector('img');
      if(!img&&a.parentElement)img=a.parentElement.querySelector('img');
      if(!img)continue;
      var href=a.getAttribute('href')||'',url=absolute(href,pageUrl);
      if(url.indexOf(new URL(src.url).origin+'/')!==0||seen[url]||/\/season-\d+-episode-\d+\//.test(url))continue;
      if(/\/(?:page|category|genre|year|search|login|register|contact|about|privacy|tag)(?:\/|$)/i.test(url))continue;
      if(isFlix){
       var link=new URL(url);
       if(!/^\/(?:films|serials|cartoons|anime)\/[^/]+\/?$/.test(link.pathname)||(!story&&link.pathname.indexOf(base.pathname)!==0))continue;
       if((story||src.mediaType)&&a.closest&&a.closest('nav,header,footer,.xfsort-select'))continue;
       if(link.pathname==='/serials/multseial/')continue;
       url=link.origin+link.pathname;
       if(seen[url])continue;
      }
      var title=(a.getAttribute('title')||img.getAttribute('alt')||a.textContent||'').replace(/\s+/g,' ').trim();
      var flixTitle=isFlix&&a.querySelector('.vi-title');
      if(flixTitle&&flixTitle.textContent)title=flixTitle.textContent.trim();
      if(isFlix)title=title.replace(/^(?:смотреть онлайн|смотреть|дивитися онлайн|дивитися)\s*[:\-–—]?\s*/i,'').trim();
      if(title.length<(src.linkedPages?1:3)||title.length>130)continue;
      var poster=img.getAttribute('data-src')||img.getAttribute('data-original')||img.getAttribute('data-lazy-src')||img.getAttribute('src')||'';
      if(!poster||poster.indexOf('data:')===0)continue;
      poster=absolute(poster,pageUrl);
      if(!/^https?:\/\//i.test(poster))continue;
      seen[url]=true;
      var path=new URL(url).pathname;
      var person=host==='uaserials.com'&&(/\/(?:actors?|persons?|people|personality|cast)\//i.test(path)||!!a.closest('[itemtype*="schema.org/Person"],.actor-card,.person-card,.search-actor,.search-person'));
      var kind=person?'person':src.mediaType?src.mediaType:/\/(?:series|serials)\//i.test(path)?'tv':/\/(?:films|cartoons)\//i.test(path)?'movie':cat==='ext_uaserials'?'movie':cat==='ext_uaserials_series'?'tv':'';
      var fields=host==='uaserials.com'?uaCardFields(title,person):{title:title};
      if(isFlix){
       var names=String(a.getAttribute('alt')||img.getAttribute('alt')||'').split(/\s+\/\s+/);
       if(names.length>1&&/[a-z]/i.test(names[names.length-1]))fields.original=names[names.length-1].trim();
       cardFieldsFromDom(fields,a.closest&&a.closest('.video-item')||a,a,img);
       var filterYear=items.xf&&items.xf.god&&items.xf.god.active;
       if(/^(?:19|20)\d{2}$/.test(filterYear))fillCard(fields,{year:filterYear});
      }
      if(host==='uaserials.com'&&!person){
       var card=a.closest('.short-item,.short,.th-item,.short-card,[itemtype$="/Movie"],[itemtype$="/TVSeries"]')||a;
       if(card){
        var main=card.querySelector('.th-title'),original=card.querySelector('.th-title-oname');
        var combined=uaCardFields((card.textContent||'').replace(/\s+/g,' ').trim(),false);
        if(main&&main.textContent.trim()){
         var parsedMain=uaCardFields(main.textContent,false);
         if(parsedMain.title)fields.title=parsedMain.title;
         if(parsedMain.original)fields.original=parsedMain.original;
         fillCard(fields,parsedMain);
        }
        if(original&&original.textContent.trim())fields.original=original.textContent.trim();
        if(!fields.year&&combined.year)fields.year=combined.year;
        if(!fields.rating&&combined.rating)fields.rating=combined.rating;
        cardFieldsFromDom(fields,card,a,img);
        fillCard(fields,uaInfo[cardKey({url:url})]);
       }
      }
      if(person){rememberActor(fields.title,poster);rememberActor(fields.original,poster);rememberActor(img.getAttribute('alt'),poster);}
      items.push({title:fields.title,original_title:fields.original||'',year:fields.year||0,rating:fields.rating||0,age_rating:fields.age_rating||'',poster:poster,url:url,id:url,external_source:isFlix?'UAFLIX':src.name,media_type:kind});
      if(items.length>=80)break;
     }
     if(story){items.nextUrl=flixNextSearch(doc,anchors,story,page,items.length);}
     else if(src.linkedPages){
      // Only offer the next numbered page explicitly linked by this section.
      var nextPath=root.pathname+'page/'+(page+1);
      for(var n=0;n<anchors.length;n++){
       try{
        var target=new URL(anchors[n].getAttribute('href'),pageUrl);
        if(target.origin===base.origin&&!target.username&&!target.password&&!target.search&&target.pathname.replace(/\/$/,'')===nextPath){
         items.nextUrl=target.origin+target.pathname;break;
        }
       }catch(ignore){}
      }
     }
     if(isFlix||host==='uaserials.com'){
      rememberPage(items);
      enrichCards(items);
     }
     if(!src.linkedPages&&options&&options.url&&host==='uaserials.com')items.nextUrl=uaNextLink(doc,pageUrl,options.root||pageUrl);
     finish(null,items);
    }catch(e){finish(e);}
   },function(e){finish(Error('HTTP: '+String(e&&e.message||e&&e.status||'помилка')));},post,{dataType:'text'});
  }catch(e){finish(e);}
 });
}


function probePlayerMessages(pageUrl) {
 return new Promise(function(resolve) {
  var iframe, timer, done=false, urls=[];
  function finish(status) {
   if(done)return;
   done=true;clearTimeout(timer);
   window.removeEventListener('message',receive,false);
   if(iframe&&iframe.parentNode)iframe.parentNode.removeChild(iframe);
   resolve({status:status,urls:urls});
  }
  function receive(event) {
   if(event.origin!==origin)return;
   var data='';
   try{data=typeof event.data==='string'?event.data:JSON.stringify(event.data);}catch(e){}
   var matches=data.match(/https?:[^\\s"'<>]+/g)||[];
   matches.forEach(function(url) {
    if(/\\.(m3u8|mp4|mpd)(\\?|$)/i.test(url)&&urls.indexOf(url)<0&&urls.length<8)urls.push(url);
   });
  }
  var origin;
  try{origin=new URL(pageUrl,location.href).origin;}catch(e){return finish('Некоректна адреса');}
  window.addEventListener('message',receive,false);
  try{
   iframe=document.createElement('iframe');
   iframe.style.cssText='position:absolute;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0';
   iframe.setAttribute('sandbox','allow-scripts allow-same-origin');
   iframe.onload=function(){
    try{iframe.contentWindow.postMessage({type:'tortuga:getInfo'},origin);}catch(e){}
   };
   document.body.appendChild(iframe);
   timer=setTimeout(function(){finish(urls.length?'URL отримано':'Відео URL не отримано: iframe, CSP або протокол');},6500);
   iframe.src=pageUrl;
  }catch(e){finish('iframe: '+e.message);}
 });
}

function externalStreams(pageUrl){
 return new Promise(function(resolve,reject){
  var finished=false,timer=setTimeout(function(){finish(Error('Таймаут сторінки 15 с'));},15000);
  function finish(err,result){
   if(finished)return;finished=true;clearTimeout(timer);
   if(err)reject(err);else resolve(result);
  }
  try{
   var req=new Lampa.Reguest();
   if(typeof req.native!=='function')return finish(Error('Native HTTP недоступний'));
   req.native(pageUrl,function(raw){
    try{
     var html=typeof raw==='string'?raw:(raw&&typeof raw.data==='string'?raw.data:JSON.stringify(raw||''));
     var doc=new DOMParser().parseFromString(String(html),'text/html');
     var candidates=[],seen={},embedded=[],diagnostics=[{url:pageUrl,status:'HTML OK',bytes:html.length}];
     function add(url,origin){
      if(!url)return;
      url=String(url).replace(/&amp;/g,'&').replace(/\\\//g,'/');
      if(/^(?:blob:|data:|javascript:)/i.test(url))return;
      url=absolute(url,pageUrl);
      if(!/^https?:\/\//i.test(url)||seen[url])return;
      seen[url]=true;
      if(/\.(?:m3u8|mp4|mpd)(?:[?#]|$)/i.test(url))candidates.push({url:url,origin:origin});
      else if(origin==='iframe')embedded.push(url);
     }
     var els=doc.querySelectorAll('video[src],video source[src],source[src],iframe[src]');
     for(var i=0;i<els.length;i++)add(els[i].getAttribute('src'),els[i].tagName.toLowerCase());
     var attrs=doc.querySelectorAll('[data-file],[data-video],[data-src],[data-hls]');
     for(var j=0;j<attrs.length;j++){
      ['data-file','data-video','data-src','data-hls'].forEach(function(k){
       var v=attrs[j].getAttribute(k);
       if(v&&/\.(?:m3u8|mp4|mpd)(?:[?#]|$)/i.test(v))add(v,k);
      });
     }
     var re=/(?:https?:)?(?:\\\/\\\/|\/\/)[^\s"'<>\\]+?\.(?:m3u8|mp4|mpd)(?:\?[^\s"'<>\\]*)?/gi,m;
     while((m=re.exec(html))&&candidates.length<20)add(m[0],'html');
     var indicators=[];
     var terms=['player','iframe','embed','video','m3u8','mp4','jwplayer','plyr','hls','ajax','dle','kodik','ashdi','collaps','moonwalk'];
     var lowerHtml=html.toLowerCase();
     terms.forEach(function(term){
      var pos=0,total=0;
      while((pos=lowerHtml.indexOf(term,pos))!==-1&&total<999){total++;pos+=term.length;}
      if(total)indicators.push(term+': '+total);
     });
     var scripts=doc.querySelectorAll('script[src]'),scriptUrls=[];
     for(var si=0;si<scripts.length&&scriptUrls.length<15;si++){
      var scriptUrl=absolute(scripts[si].getAttribute('src'),pageUrl);
      if(scriptUrl&&/^https?:/i.test(scriptUrl))scriptUrls.push(scriptUrl);
     }
     var clues=[],playerSnippets=[],ajaxCalls=[];
     function cleanSnippet(value){
      return String(value||'').replace(/<[^>]*>/g,' ').replace(/\\u00(?:22|3c|3e)/gi,' ').replace(/\s+/g,' ').trim().slice(0,230);
     }
     var tags=doc.querySelectorAll('[id],[class],[data-src],[data-url],[data-file],[data-player]');
     for(var ti=0;ti<tags.length&&clues.length<12;ti++){
      var tag=tags[ti];
      var signature=(tag.tagName+' '+(tag.id||'')+' '+(typeof tag.className==='string'?tag.className:'')).toLowerCase();
      if(!/player|video|episode|series|season|voice|translation|tabs|playlist/.test(signature))continue;
      var attrsText=[];
      for(var ai=0;ai<tag.attributes.length&&attrsText.length<6;ai++){
       var at=tag.attributes[ai];
       if(/^(id|class|data-|onclick)/i.test(at.name))attrsText.push(at.name+'='+at.value.slice(0,80));
      }
      var entry=cleanSnippet(tag.tagName+' '+attrsText.join(' '));
      if(entry&&clues.indexOf(entry)<0)clues.push(entry);
     }
     var inlineScripts=doc.querySelectorAll('script:not([src])');
     for(var is=0;is<inlineScripts.length&&ajaxCalls.length<12;is++){
      var source=inlineScripts[is].textContent||'';
      var rx=/\$\.ajax\s*\(|\$\.post\s*\(|\$\.get\s*\(|fetch\s*\(|dle_news_id|player|playlist|episode/gi;
      var match,found=0;
      while((match=rx.exec(source))&&found<3&&ajaxCalls.length<12){
       var context=cleanSnippet(source.slice(Math.max(0,match.index-75),match.index+155));
       if(context&&!/googletag|adsbygoogle|mirdox|banner|analytics|ratingCount/i.test(context)){
        ajaxCalls.push(context);found++;
       }
      }
     }
     var patterns=['dle-player','dle_player','player-container','player_block','video-player','video_player','data-player','data-file','episode','playlist'];
     patterns.forEach(function(term){
      var start=0,found=0;
      while((start=lowerHtml.indexOf(term,start))>=0&&found<2&&playerSnippets.length<16){
       var snippet=cleanSnippet(html.slice(Math.max(0,start-70),Math.min(html.length,start+180)));
       if(snippet&&!/googletag|adsbygoogle|mirdox|banner/i.test(snippet))playerSnippets.push(term+': '+snippet);
       start+=term.length;found++;
      }
     });
     var playerTree=[];
     var playerRoot=doc.querySelector('#player, .fplayer');
     if(playerRoot){
      var tree=playerRoot.outerHTML||'';
      var limit=8000;
      playerTree.push('Контейнер #player: '+tree.length+' символів');
      for(var off=0;off<tree.length&&off<limit;off+=260){
       playerTree.push('HTML #player '+(off+1)+'-'+Math.min(off+260,tree.length)+': '+tree.slice(off,off+260).replace(/\s+/g,' '));
      }
      var playerLinks=playerRoot.querySelectorAll('a[href],iframe[src],video[src],source[src],[data-src],[data-file],[data-url],[onclick]');
      for(var pi=0;pi<playerLinks.length&&pi<30;pi++){
       var pn=playerLinks[pi],pv=pn.getAttribute('href')||pn.getAttribute('src')||pn.getAttribute('data-src')||pn.getAttribute('data-file')||pn.getAttribute('data-url')||pn.getAttribute('onclick');
       if(pv)playerTree.push('Атрибут '+(pi+1)+': '+pn.tagName+' '+pv.slice(0,220));
      }
     }else playerTree.push('Контейнер #player / .fplayer не знайдено');
     var encodedInfo=[];
     if(playerRoot){
      var scanNodes=[playerRoot],desc=playerRoot.querySelectorAll('*');
      for(var di=0;di<desc.length&&di<80;di++)scanNodes.push(desc[di]);
      for(var ni=0;ni<scanNodes.length&&encodedInfo.length<30;ni++){
       var node=scanNodes[ni],attrsList=node.attributes||[];
       for(var aj=0;aj<attrsList.length&&encodedInfo.length<30;aj++){
        var at=attrsList[aj],value=at.value||'';
        if(!value||at.name==='class'||at.name==='style')continue;
        encodedInfo.push(node.tagName+' '+at.name+' ('+value.length+'): '+value.slice(0,145));
       }
      }
      var textContent=playerRoot.textContent||'';
      var tokens=textContent.match(/[A-Za-z0-9+/_=-]{80,}/g)||[];
      for(var bi=0;bi<tokens.length&&bi<8;bi++){
       var token=tokens[bi];
       encodedInfo.push('Закодований блок '+(bi+1)+' · '+token.length+' символів · початок: '+token.slice(0,65));
       if(typeof atob==='function'&&/^[A-Za-z0-9+/]+={0,2}$/.test(token)&&token.length%4===0){
        try{
         var decoded=atob(token);
         var readable=decoded.replace(/[^\x20-\x7e]/g,' ').slice(0,150);
         encodedInfo.push('Base64 проба '+(bi+1)+': '+readable);
        }catch(e){}
       }
      }
     }
     var controlInfo=[],jsFindings=[],jsErrors=[];
     var control=doc.querySelector('player-control,[data-tag1]');
     if(control){
      controlInfo.push('Елемент: '+control.tagName);
      for(var ca=0;ca<control.attributes.length;ca++){
       var attribute=control.attributes[ca];
       if(!/^data-/.test(attribute.name))continue;
       if(attribute.name==='data-tag1'){
        try{
         var payload=JSON.parse(attribute.value);
         controlInfo.push('data-tag1 JSON: '+Object.keys(payload).join(', '));
         ['ciphertext','iv','salt'].forEach(function(key){
          if(payload[key])controlInfo.push(key+': '+String(payload[key]).length+' символів');
         });
        }catch(ex){controlInfo.push('data-tag1 JSON: '+ex.message);}
       }else controlInfo.push(attribute.name+': '+attribute.value.slice(0,90));
      }
     }else controlInfo.push('player-control не знайдено');
     var inlinePlayerInfo=[],inlineHits=0;
     function inlineContext(code,index,term){
      var left=Math.max(0,index-110),right=Math.min(code.length,index+230);
      return term+' @'+index+': '+code.slice(left,right).replace(/\s+/g,' ').replace(/(ciphertext|salt|iv)\s*[:=]\s*["'][^"']{30,}["']/gi,'$1: [приховано]').slice(0,340);
     }
     for(var ip=0;ip<inlineScripts.length&&inlinePlayerInfo.length<16;ip++){
      var code=inlineScripts[ip].textContent||'';
      if(!code||/googletagmanager|adsbygoogle|ratingCount|analytics/i.test(code.slice(0,350)))continue;
      var rx=/(player-control|data-tag1|ciphertext|CryptoJS\.AES|CryptoJS\.PBKDF2|AES\.decrypt|decrypt\s*\(|getAttribute\s*\(\s*['"]data-tag1)/gi;
      var m,count=0;
      while((m=rx.exec(code))&&count<3&&inlinePlayerInfo.length<16){
       inlinePlayerInfo.push('INLINE '+(ip+1)+' ('+code.length+'): '+inlineContext(code,m.index,m[0]));
       count++;inlineHits++;
      }
     }
     if(!inlineHits)inlinePlayerInfo.push('INLINE: викликів дешифрування або data-tag1 у вбудованих скриптах немає');
     var controlParent=control&&control.parentElement;
     if(controlParent){
      inlinePlayerInfo.push('PLAYER-CONTROL: батько '+controlParent.tagName+' #'+(controlParent.id||'—')+' .'+String(controlParent.className||'').slice(0,70));
      var adjacent=controlParent.querySelectorAll('script:not([src])');
      inlinePlayerInfo.push('PLAYER-CONTROL: локальних script '+adjacent.length);
     }
     var relevantScripts=scriptUrls.filter(function(u){return /(?:index|player|app|main|bundle|crypto)/i.test(u)&&!/ads|banner|player_down|google/i.test(u);}).sort(function(a,b){return (/index(?:\.|-)/i.test(b)?1:0)-(/index(?:\.|-)/i.test(a)?1:0);}).slice(0,7);
     var queue=embedded.slice(0,3),checked=0,errors=[];
     function finishScan(){finish(null,{streams:candidates.slice(0,20),iframes:embedded.slice(0,8),checked:checked,errors:errors,diagnostics:diagnostics,bytes:html.length,indicators:indicators,scripts:scriptUrls,clues:clues,playerSnippets:playerSnippets,ajaxCalls:ajaxCalls,playerTree:playerTree,encodedInfo:encodedInfo,controlInfo:controlInfo,jsFindings:jsFindings,jsErrors:jsErrors,inlinePlayerInfo:inlinePlayerInfo});}
     function scanNext(){
      if(!queue.length)return finishScan();
      var url=queue.shift(),done=false,child=new Lampa.Reguest();
      checked++;
      var timer2=setTimeout(function(){complete(null,'Iframe timeout');},7000);
      function complete(raw,error){
       if(done)return;
       done=true;clearTimeout(timer2);
       if(error)errors.push(error);
       diagnostics.push({url:url,status:error||'HTML OK',bytes:raw?String(raw).length:0});
       if(raw){
        try{
         var page=new DOMParser().parseFromString(String(raw),'text/html');
         var nodes=page.querySelectorAll('video[src],source[src],[data-file],[data-hls]');
         for(var k=0;k<nodes.length;k++){
          var value=nodes[k].getAttribute('src')||nodes[k].getAttribute('data-file')||nodes[k].getAttribute('data-hls');
          if(!value)continue;
          var low=value.toLowerCase();
          if(low.indexOf('.m3u8')===-1&&low.indexOf('.mp4')===-1&&low.indexOf('.mpd')===-1)continue;
          var full=absolute(value,url);
          if(!seen[full]){seen[full]=true;candidates.push({url:full,origin:'iframe'});}
         }
        }catch(ex){errors.push(ex.message);}
       }
       scanNext();
      }
      try{
       child.native(url,function(raw){complete(typeof raw==='string'?raw:JSON.stringify(raw||''));},function(){complete(null,'Iframe HTTP error');},false,{dataType:'text'});
      }catch(ex){complete(null,ex.message);}
     }
     function scanScript(){
      if(!relevantScripts.length)return scanNext();
      var scriptUrl=relevantScripts.shift(),completed=false,request=new Lampa.Reguest();
      var guard=setTimeout(function(){doneScript(null,'timeout');},5500);
      function doneScript(raw,error){
       if(completed)return;
       completed=true;clearTimeout(guard);
       if(error)jsErrors.push(scriptUrl.slice(0,90)+': '+error);
       else{
        var code=String(raw||''),filename=scriptUrl.split('/').pop(),found=0;
        if(!/crypto-js|polyfills|jquery|waypoints|notification|qrcode/i.test(filename)){
         var checks=[['getInfo запит','tortuga:getInfo'],['формування запиту','_getValueToSend'],['встановлення URL','_setUrl'],['передача повідомлень','postMessage'],['отримання відповіді','addEventListener']];
         checks.forEach(function(entry){var pos=code.indexOf(entry[1]);if(pos>=0)jsFindings.push(filename+' · '+entry[0]+' @'+pos);});
         var at=code.indexOf('tortuga:getInfo');
         if(at>=0){
          var context=code.slice(Math.max(0,at-120),at+900);
          ['source','url','data','payload','result','response'].forEach(function(field){
           if(context.indexOf(field)>=0)jsFindings.push('getInfo: можливе поле '+field);
          });
         }
         var urls=code.match(/https?:[^"' <>]{8,250}/g)||[];
         urls.filter(function(u){return u.indexOf('.m3u8')>=0||u.indexOf('.mp4')>=0||u.indexOf('.mpd')>=0;}).slice(0,3).forEach(function(u){jsFindings.push('Відео URL у JS: '+u.slice(0,160));});
         if(!jsFindings.length&&/index\.js/i.test(filename))jsFindings.push(filename+': цільових викликів немає');
        }
       }
       scanScript();
      }
      try{request.native(scriptUrl,function(raw){doneScript(typeof raw==='string'?raw:JSON.stringify(raw||''));},function(){doneScript(null,'HTTP error');},false,{dataType:'text'});}catch(ex){doneScript(null,ex.message);}
     }
     scanScript();
    }catch(e){finish(e);}
   },function(e){finish(Error('HTTP: '+String(e&&e.message||e&&e.status||'помилка')));},false,{dataType:'text'});
  }catch(e){finish(e);}
 });
}

function debugMenu(){
 var rows=[];try{rows=JSON.parse(localStorage.getItem('uas_debug_v1')||'[]');}catch(e){}
 if(!Array.isArray(rows))rows=[];
 var items=rows.slice(0,20).map(function(r,i){
  if(r.data&&r.data.replyFormat){
   var d=r.data,code=d.httpStatus&&d.httpStatus!=='unknown'?'HTTP '+d.httpStatus:'HTTP ?';
   return {title:(r.time||'').slice(11,19)+' · '+r.stage+' · '+d.path+' · '+code+(d.bodyCode?' · текст '+d.bodyCode:'')+' · '+(d.parseOutcome||d.callback),value:String(i)};
  }
  return {title:(r.time||'').slice(11,19)+' · '+r.stage+' · '+(r.data.path||'')+' · '+(r.data.bodyCode||r.data.status||r.data.messageKind||r.data.length||r.data.htmlLength||''),value:String(i)};});
 if(hiddenTitles.length)items.push({title:'Показати приховані через 403 ('+hiddenTitles.length+')',value:'restore403'});
 items.push({title:'Очистити журнал',value:'clear'});
 Lampa.Select.show({title:'UA Search · Debug (локально)',items:items,onBack:function(){setTimeout(menu,80);},onSelect:function(item){
  Lampa.Select.hide();
  if(item.value==='restore403'){
   hiddenTitles=[];
   note(saveHiddenTitles()?'Приховані записи повернуто':'Записи повернуто до перезапуску');
   return setTimeout(debugMenu,100);
  }
  if(item.value==='clear'){try{localStorage.removeItem('uas_debug_v1');}catch(e){}return setTimeout(debugMenu,100);}
  var r=rows[Number(item.value)];if(!r)return;
  var keys=Object.keys(r.data||{});
  if(r.data&&r.data.replyFormat){
   var first=['path','replyFormat','callback','httpStatus','bodyCode','contentType','redirect','finalUrlChange','parseOutcome'];
   keys=first.filter(function(k){return keys.indexOf(k)>=0;}).concat(keys.filter(function(k){return first.indexOf(k)<0;}));
  }
  var fields=keys.map(function(k){return {title:k+': '+String(r.data[k]),value:k};});
  fields.unshift({title:'Версія: '+r.version+' · '+r.time,value:'info'});
  setTimeout(function(){Lampa.Select.show({title:'Debug · '+r.stage,items:fields,onBack:function(){setTimeout(debugMenu,80);},onSelect:function(){Lampa.Select.hide();setTimeout(debugMenu,80);}});},100);
 }});
}
function menu(){
 openMenuGroup('UA Search 1.5.68',[
  {title:'Мої списки',value:'group_lists'},
  {title:'UA Serials',value:'group_uaserials'},
  {title:'UAFLIX',value:'group_uafix'},
  {title:UA_KINO_ENABLED?'UA Kino':'UA Kino · тимчасово вимкнено',value:'group_uakino',ghost:!UA_KINO_ENABLED,noenter:!UA_KINO_ENABLED}
 ],false);
}
function openMenuGroup(title,choices,sub){
 Lampa.Select.show({title:title,items:choices,onBack:function(){setTimeout(sub?menu:focusMenu,80);},onSelect:function(item){
  if(!UA_KINO_ENABLED&&(item.value==='group_uakino'||item.value==='find_new'))return;
  try{Lampa.Select.hide();}catch(e){}
  var value=item.value;
  if(value==='debug_local')return setTimeout(debugMenu,100);
  if(value==='group_lists')return setTimeout(function(){
   openMenuGroup('Мої списки',[
    {title:'▶ Продовжити перегляд',value:'watch_continue'},
    {title:'Історія переглядів',value:'watch_all'},
    {title:'Переглянути пізніше',value:'watch_later'}
   ],true);
  },100);
  if(value.indexOf('watch_')===0)return show('',value,item.title);
  if(value==='group_uakino')return setTimeout(function(){openMenuGroup('UA Kino',[{title:'⌕ Пошук',value:'search'}].concat(CATS.map(function(c){return {title:c[1],value:c[0]};})),true);},100);
  if(value==='group_uafix')return setTimeout(function(){
   openMenuGroup('UAFLIX',[
    {title:'⌕ Пошук',value:'find_ext_uafix'},
    {title:'Фільми',value:'ext_uafix'},
    {title:'Серіали',value:'ext_uafix_series'},
    {title:'Мультфільми',value:'ext_uafix_cartoons'},
    {title:'Мультсеріали',value:'ext_uafix_animated_series'}
   ],true);
  },100);
  if(value==='group_uaserials')return setTimeout(function(){openMenuGroup('UA Serials',[
   {title:'⌕ Пошук',value:'find_ext_uaserials'},
   {title:'Фільми',value:'ext_uaserials'},
   {title:'Серіали',value:'ext_uaserials_series'}
  ],true);},100);
  if(value==='search_sources')return setTimeout(function(){openMenuGroup('Пошук · джерело',[{title:'UA Serials · Фільми',value:'find_ext_uaserials'},{title:'UA Serials · Серіали',value:'find_ext_uaserials_series'},{title:'UAFLIX',value:'find_ext_uafix'}].concat(UA_KINO_ENABLED?[{title:'UA Kino',value:'find_new'}]:[]),true);},100);
  if(value.indexOf('find_')===0)return setTimeout(function(){search(value.slice(5));},180);
  if(value==='search')return setTimeout(search,180);
  if(value.indexOf('ext_')===0){var source=EXTERNAL_SOURCES[value.slice(4)];if(source)show('',value,source.name);return;}
  var cat=CATS.filter(function(c){return c[0]===value;})[0];if(cat)show('',value,cat[1]);
 }});
}
function addMenu(){
 // Lampa may rebuild or reorder the navigation after plugin initialization.
 // Reposition the existing entry on every check, not just when creating it.
 var entries=$('.menu [data-uas133="menu"]');
 var first=$('.menu .menu__item').not('[data-uas133="menu"]').first();
 var list=first.length?first.parent():$('.menu .menu__list').first();
 if(!list.length)return;
 var el=entries.first();
 if(!el.length){
  el=$('<li class="menu__item selector" data-uas133="menu"><div class="menu__ico">UA</div><div class="menu__text">UA Search</div></li>');
  el.on('hover:enter',menu);
 }
 if(entries.length>1)entries.slice(1).remove();
 // Insert before the actual first navigation item, even if Lampa moved us.
 if(first.length){
  if(el[0]!==first.prev()[0])first.before(el);
 }else if(el.parent()[0]!==list[0]||el.index()!==0){
  list.prepend(el);
 }
}
function addSearch(){
 var area=$('.activity--active').find('.search,.search-box,.search__body').first();
 if(!area.length||area.find('[data-uas133="search"]').length)return;
 var el=$('<div class="uas133-search selector" data-uas133="search">UA Search · українські фільми</div>');
 el.on('hover:enter click',search);
 area.prepend(el);
}
function init(){
 if(!window.Lampa||!Lampa.Component||!Lampa.Activity||!Lampa.Select||!Lampa.Input||!window.$)return setTimeout(init,500);
 Lampa.Component.add(COMPONENT,Page);
 if(Lampa.Listener&&typeof Lampa.Listener.follow==='function')Lampa.Listener.follow('request_secuses',collectMovieRows);
 var css='.uas133-page{height:100%}.uas133-filters{display:flex;flex-wrap:wrap;gap:.7em;padding:1.2em 3em .4em}.uas133-filter{padding:.65em 1em;border-radius:.5em;background:#303642;color:#fff}.uas133-filter.focus{background:#fff;color:#111}.uas133-status{padding:.4em 3em;font-size:.9em;opacity:.7}.uas133-body{padding:1em 3em 4em}.uas133-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:1.2em}.uas133-card{min-width:0;padding:.4em;border-radius:.6em}.uas133-card.focus{background:#fff;color:#111}.uas133-poster{aspect-ratio:2/3;background:#252a35 center/cover no-repeat;border-radius:.35em}.uas133-name{font-size:1.1em;font-weight:600;margin-top:.5em;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}.uas133-meta{font-size:.9em;opacity:.7;margin-top:.3em}.uas133-empty{padding:2em;opacity:.7}.uas133-search{padding:.7em 1em;margin:.5em;border-radius:.5em;background:#1f6feb;color:#fff}.uas133-detail{padding:1.5em 3em 5em}.uas133-detail-head{display:flex;gap:2em;margin-bottom:1.5em}.uas133-detail-poster{width:13em;min-width:13em;aspect-ratio:2/3;background:#252a35 center/cover no-repeat;border-radius:.5em}.uas133-genres:not(:empty){margin-top:.55em;line-height:1.35}.uas133-detail-info{flex:1;min-width:0}.uas133-detail-title{font-size:2em;font-weight:700;margin-bottom:.4em}.uas133-age{display:inline-block;margin:.65em 0;padding:.35em .7em;border:1px solid rgba(255,255,255,.45);border-radius:.35em;font-weight:600}.uas133-description{font-size:1.05em;line-height:1.5;max-width:55em;margin-top:1em}.uas133-reactions{font-size:1.2em;margin:1em 0}.uas133-heading{font-size:1.4em;font-weight:700;margin:1em 0 .6em}.uas133-cast{display:flex;gap:1em;overflow-x:auto;margin-bottom:1.5em}.uas133-actor{width:8em;min-width:8em}.uas133-actor-photo{width:100%;aspect-ratio:2/3;background:#252a35 center/cover no-repeat;border-radius:.4em}.uas133-stream-status{opacity:.7;font-size:.9em;margin-top:1em}.uas133-detail-info{min-width:0;flex:1;align-self:center}.uas133-detail-head{margin-bottom:1.4em}.uas133-actions{display:flex;align-items:center;position:relative;gap:.6em;overflow-x:auto;scrollbar-width:none;padding:.65em .15em;margin-top:.55em}.uas133-actions::-webkit-scrollbar{display:none}.uas133-action{flex:none;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:0 1em;height:3.1em;border-radius:1em;background:rgba(12,16,24,.68);color:white;transition:background-color .16s,color .16s}.uas133-action svg{width:1.55em;height:1.55em;flex:none}.uas133-action span{display:block;max-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;opacity:0;transition:opacity .16s,margin .18s,max-width .2s ease-out}.uas133-action.focus{background:#fff;color:#161921;box-shadow:0 .18em .55em rgba(0,0,0,.22)}.uas133-action.focus span{max-width:19em;max-width:min(19em,52vw);margin-left:.68em;opacity:1}.uas133-action[aria-pressed=true] svg{color:#79d7ff}.uas133-action.focus[aria-pressed=true] svg{color:#076690}.uas133-action[data-action=later][aria-pressed=true] svg{fill:currentColor}.uas133-cast{padding:.4em 0}.uas133-actor{overflow-wrap:anywhere}.uas133-actor.focus{background:#fff;color:#171a21;border-radius:.4em}.uas133-detail-summary[data-expanded="1"]{max-height:42vh;overflow-y:auto}.uas133-detail-summary{box-sizing:content-box;max-height:6em;overflow:hidden;border-radius:.5em;padding:0 .65em;margin:.65em -.65em}.uas133-detail-summary[data-expanded="0"]{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical}.uas133-detail-summary.focus{outline:2px solid #fff;background:rgba(255,255,255,.08)}.uas133-episode-track{display:flex;gap:1em;overflow-x:auto;padding:.4em .2em 1em;margin-bottom:1.3em}.uas133-episode{width:13em;min-width:13em;padding:.4em;border-radius:.6em;background:#252b36}.uas133-episode.focus{background:#fff;color:#111}.uas133-episode-active{outline:2px solid #24b8df}.uas133-episode-image{width:100%;aspect-ratio:16/9;background:#202733 center/cover no-repeat;border-radius:.35em;display:flex;align-items:center;justify-content:center}.uas133-episode-placeholder{font-size:2em;opacity:.5}.uas133-episode-name{font-size:1em;font-weight:600;margin-top:.6em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}body.true--mobile .uas133-grid{grid-template-columns:repeat(3,minmax(0,1fr))}';
 css += '@media(max-aspect-ratio: 1/1){.uas133-detail-head{flex-wrap:wrap}.uas133-detail-info{flex-basis:100%}.uas133-detail-head .uas133-detail-poster{flex-basis:7em;height:10.5em}}';
 css += '.uas133-grid{display:flex!important;flex-wrap:wrap;gap:0!important;margin:0 -.5em}.uas133-grid>.uas133-card{box-sizing:border-box;flex:0 0 20%;width:20%;max-width:20%;padding:.5em}.uas133-poster,.uas133-actor-photo{height:0;padding-top:150%;position:relative;aspect-ratio:auto}.uas133-actor-photo>div{position:absolute;inset:0}.uas133-episode-image{height:0;padding-top:56.25%;position:relative;aspect-ratio:auto}.uas133-detail-poster{height:19.5em;aspect-ratio:auto}body.true--mobile .uas133-grid>.uas133-card{flex-basis:33.333%;width:33.333%;max-width:33.333%}';
 css += '.uas133-grid.uas133-flix-grid>.uas133-card{flex:0 0 33.333%;width:33.333%;max-width:33.333%}'+
  '.uas133-flix-card .uas133-poster,.uas133-detail-poster.uas133-flix-detail{background-size:contain;background-position:center;background-repeat:no-repeat}'+
  '.uas133-flix-grid .uas133-poster{padding-top:56.25%}'+
  '.uas133-detail-head .uas133-detail-poster.uas133-flix-detail{width:22em;min-width:0;flex:0 0 22em;height:12.375em;align-self:center}'+
  '@media(max-width:800px){.uas133-detail-head .uas133-detail-poster.uas133-flix-detail{flex-basis:14em;width:14em;height:7.875em}}';
 css += '.uas133-detail-poster{position:relative}.uas133-marks{position:absolute;top:.48em;right:.48em;display:flex;pointer-events:none}'+
  '.uas133-marks>span{display:flex;align-items:center;justify-content:center;width:1.85em;height:1.85em;margin-left:.28em;border-radius:50%;background:rgba(12,17,25,.93);box-shadow:0 1px 5px #0008}'+
  '.uas133-marks svg{width:1.27em;height:1.27em}.uas133-mark-later{color:#ffcf55}.uas133-mark-done{color:#54ee96}';
 css += '.uas133-premiere{margin-top:.55em;font-weight:600;color:#ffda79}';
 function ensureStyle(){if(document.getElementById('uas133-style'))return;var style=document.createElement('style');style.id='uas133-style';style.type='text/css';style.appendChild(document.createTextNode(css));document.head.appendChild(style);}
 var previousStyle=document.getElementById('uas133-style');if(previousStyle)previousStyle.parentNode.removeChild(previousStyle);
 ensureStyle();
 var ready=false;
 function start(){if(ready)return;ready=true;addMenu();setInterval(function(){try{ensureStyle();addMenu();addSearch();}catch(e){log(e.message);}},2000);note('UA Search 1.5.68 активовано');}
 if(window.appready)start();
 else Lampa.Listener.follow('app',function(e){if(e.type==='ready')start();});
}
init();
})();