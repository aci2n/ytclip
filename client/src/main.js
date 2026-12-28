// The userscript runs on YouTube and on the clip server's invite page.
if (location.pathname === "/invite" && location.hostname !== "www.youtube.com") {
  setupInvite();
} else {
  setupApp();
}
