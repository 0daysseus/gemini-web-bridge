'use strict';
function $(id) { return document.getElementById(id); }
function refresh() {
  chrome.runtime.sendMessage({ type: 'status' }, function (s) {
    var ok = !!(s && s.connected);
    $('dot').className = 'dot' + (ok ? ' on' : '');
    $('status').textContent = ok ? '已连接' : '未连接';
    $('pending').textContent = String((s && s.pending) || 0);
    $('eid').textContent = (s && s.extensionId) || '?';
    if (s && s.settings) {
      $('fresh').checked = !!s.settings.newChat;
      $('timeout').value = String(Math.round((s.settings.timeoutMs || 120000) / 1000));
    }
  });
}
$('refresh').addEventListener('click', refresh);
$('open').addEventListener('click', function () { chrome.runtime.sendMessage({ type: 'openGemini' }); });
$('ping').addEventListener('click', function () {
  $('tabinfo').textContent = '测试中…';
  chrome.runtime.sendMessage({ type: 'pingTab' }, function (r) {
    $('tabinfo').textContent = r && r.ok ? ('OK: ' + (r.url || r.title || '')) : ('失败: ' + ((r && r.error) || 'unknown'));
  });
});
['fresh', 'timeout'].forEach(function (id) {
  $(id).addEventListener('change', function () {
    chrome.runtime.sendMessage({ type: 'settings', settings: { newChat: $('fresh').checked, timeoutMs: Math.max(10, Number($('timeout').value) || 120) * 1000 } });
  });
});
// Client mode: where goals run. Empty = in this browser.
chrome.storage.local.get('server').then(function (o) {
  $('server').value = (o.server && o.server.url) || '';
  $('serverkey').value = (o.server && o.server.key) || '';
});
['server', 'serverkey'].forEach(function (id) {
  $(id).addEventListener('change', function () {
    var url = $('server').value.trim();
    if (url) chrome.storage.local.set({ server: { url: url, key: $('serverkey').value } });
    else chrome.storage.local.remove('server');
  });
});
refresh();
