// The userscript manager.
const storage = { credentials: { origin: location.origin, key: "" } };
const menu = {};
const copied = [];
const notified = [];
const notificationClicks = [];
const opened = [];
const GM_getValue = (name, fallback) => storage[name] ?? fallback;
const GM_setValue = (name, value) => (storage[name] = value);
const GM_registerMenuCommand = (name, run) => (menu[name] = run);
const GM_setClipboard = (text) => copied.push(text);
const GM_notification = ({ title, text, onclick }) => {
  notified.push([title, text]);
  notificationClicks.push(onclick);
};
const GM_info = { script: { version: "1.2.3" } };
const GM_openInTab = (url) => opened.push(url);
async function GM_xmlhttpRequest({ url, method, headers, data, onload, onerror }) {
  try {
    const response = await fetch(url, { method, headers, body: data });
    onload({
      status: response.status,
      response: await response.clone().blob(),
      responseText: await response.text(),
    });
  } catch {
    onerror?.();
  }
}
