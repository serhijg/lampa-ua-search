'use strict';
// Pure UI model for authorized, already available audio metadata.
// No network, decryption, or playback URL extraction.
function voiceOptions(tabs) {
    if (!Array.isArray(tabs)) return [];
    var result = [];
    tabs.forEach(function(tab, tabIndex) {
        if (!tab || tab.disabled || /трейлер|trailer|тизер|teaser|promo/i.test(tab.tabName || '')) return;
        if (Array.isArray(tab.episodes) && !tab.seasons) {
            tab.episodes.forEach(function(ep, index) {
                if (ep && typeof ep.title === 'string' && ep.title.trim()) {
                    result.push({title: ep.title.trim(), index: index, tabIndex: tabIndex, season: 1, episode: 1});
                }
            });
        }
    });
    return result;
}
function chooseVoice(options, previous) {
    if (!options.length) return null;
    return options.filter(function(o) { return o.title === previous; })[0] || options[0];
}
if (typeof module !== 'undefined') module.exports = {voiceOptions: voiceOptions, chooseVoice: chooseVoice};
