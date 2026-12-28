// The userscript manager.
const storage = { server: location.origin };
const menu = {};
const copied = [];
const notified = [];
const GM_getValue = (name, fallback) => storage[name] ?? fallback;
const GM_setValue = (name, value) => (storage[name] = value);
const GM_registerMenuCommand = (name, run) => (menu[name] = run);
const GM_setClipboard = (text) => copied.push(text);
const GM_notification = ({ title, text }) => notified.push([title, text]);
async function GM_xmlhttpRequest({ url, method, headers, data, onload, onerror }) {
  try {
    const response = await fetch(url, { method, headers, body: data });
    onload({
      status: response.status,
      responseText: await response.text(),
    });
  } catch {
    onerror();
  }
}
