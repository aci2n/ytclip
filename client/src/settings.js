// Asks for the API key and the server in the browser's own dialogs, which
// YouTube's page cannot read.
import { getKey, getServer, setKey, setServer } from "./server.js";

export function askForKey() {
  const origin = getServer();
  const key = prompt(
    `API key for ${origin} (stored privately by your userscript manager)`,
    getKey(),
  );
  if (key === null) return;
  if (origin !== getServer()) {
    alert(
      "The clip server changed while this dialog was open. Set the API key again.",
    );
    return;
  }
  setKey(key);
}

export function askForServer() {
  const server = prompt(
    "Clip server URL (HTTPS, or loopback HTTP)",
    getServer(),
  );
  if (server === null) return;
  try {
    setServer(server);
  } catch (error) {
    alert(error.message);
  }
}

// Whether there is a key, which is asked for if it is missing.
export function ensureKey() {
  if (!getKey()) askForKey();
  return Boolean(getKey());
}
