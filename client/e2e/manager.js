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
const GM_openInTab = (url) => opened.push(url);
async function GM_xmlhttpRequest({ url, method, headers, data, responseType, onload, onerror }) {
  try {
    const response = await fetch(url, { method, headers, body: data });
    const blob = responseType === "blob";
    onload({
      status: response.status,
      response: blob && (await response.blob()),
      responseText: blob ? "" : await response.text(),
    });
  } catch {
    onerror();
  }
}
