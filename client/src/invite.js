// The invite page and userscript communicate through the guide's DOM. Only
// this privileged script sees the API key returned by the server.
import { getKey, getServer, redeemInvite, validateOrigin } from "./server.js";

export function setupInvite() {
  const guide = document.getElementById("ytclip-invite");
  const button = document.getElementById("ytclip-invite-activate");
  const status = document.getElementById("ytclip-invite-status");
  const success = document.getElementById("ytclip-invite-success");
  if (!guide || !button || !status || !success) return;
  const origin = validateOrigin(location.origin);
  const code = () => location.hash.slice(1);
  const valid = () => /^[a-f0-9]{64}$/i.test(code());
  let busy = false;

  function update() {
    if (busy) return;
    const configured = getServer() === origin && Boolean(getKey());
    success.hidden = true;
    button.hidden = false;
    button.disabled = !valid();
    if (valid()) {
      status.textContent = "Click Activate invite to configure ytclip automatically.";
    } else if (code()) {
      status.textContent = "This invitation link is invalid. Request a new link from your administrator.";
    } else if (configured) {
      status.textContent = "ytclip is configured for this server.";
      button.hidden = true;
      success.hidden = false;
    } else {
      status.textContent = "Open the complete invitation link you received.";
    }
  }

  button.addEventListener("click", async (event) => {
    if (!event.isTrusted || busy || !valid()) return;
    if (
      getKey() &&
      !confirm(
        `Activate the invite from ${origin}? This replaces your existing ytclip API key and server settings. Save your old key from the userscript menu on YouTube first if you still need to manage its clips.`,
      )
    ) return;
    const invite = code();
    busy = true;
    button.disabled = true;
    status.textContent = "Activating your invitation…";
    try {
      await redeemInvite(origin, invite);
    } catch (error) {
      const advice = error.status === 404 || error.status === 410
        ? "Request a new invitation from your administrator."
        : "Try again. If the invitation has been used, contact your administrator.";
      status.textContent = `${error.message}. ${advice}`;
      busy = false;
      if (code() !== invite) update();
      else button.disabled = !valid();
      return;
    }
    busy = false;
    if (code() !== invite) {
      update();
      return;
    }
    // Keep the fragment during installation so a refresh works. Once used,
    // remove it from this history entry when the browser permits it.
    try {
      history.replaceState(null, "", location.pathname + location.search);
    } catch {
      // The credentials are already saved; history cleanup is best effort.
    }
    status.textContent = "Invitation activated. Your API key has been saved.";
    button.hidden = true;
    success.hidden = false;
  });
  window.addEventListener("hashchange", update);
  status.hidden = false;
  guide.dataset.ytclipInvite = "1";
  update();
}
