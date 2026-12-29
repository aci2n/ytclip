// The invite page and userscript communicate through the page's DOM. Only this
// privileged script sees the API key, which it generates.

function setupInvite() {
  const { hash, origin, pathname } = location;
  const code = hash.slice(1);

  // The page has a section for each state, except for failures.
  function show(state, problem = "") {
    for (const section of document.querySelectorAll("section")) {
      section.hidden = section.id !== state;
    }
    document.getElementById("problem").textContent = problem;
  }

  document.getElementById("activate").addEventListener("click", async (event) => {
    if (!event.isTrusted) return;
    const question =
      "ytclip is already set up here. Use this invite instead? If it is for another account, you can then only manage your current clips on your other devices.";
    if (getKey() && !confirm(question)) return;
    show("activating");
    try {
      await redeemInvite(origin, code);
    } catch ({ message, status }) {
      if (status === 404 || status === 410) {
        show("failed", `${message}. Ask for a new link.`);
      } else {
        show("ready", `${message}. Try again.`);
      }
      return;
    }
    show("done");
    // Until now, the code had to survive reloading the page.
    history.replaceState(null, "", pathname);
  });
  // Opening another invite in this tab does not load the page again.
  window.addEventListener("hashchange", () => location.reload());

  if (/^[a-f0-9]{64}$/i.test(code)) show("ready");
  else if (!code && getKey() && getServer() === origin) show("done");
  else show("failed", "This link is incomplete. Open the whole link you received.");
}
