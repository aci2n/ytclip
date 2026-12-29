// Control headless Firefox through WebDriver BiDi, without dependencies.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TIMEOUT = 5000;

// WebDriver's codes for keys without a character.
const KEYS = {
  Alt: "\uE00A",
  ArrowDown: "\uE015",
  ArrowLeft: "\uE012",
  ArrowRight: "\uE014",
  ArrowUp: "\uE013",
  Control: "\uE009",
  Enter: "\uE007",
  Escape: "\uE00C",
  Shift: "\uE008",
  Tab: "\uE004",
};

export async function launch() {
  const profile = await mkdtemp(join(tmpdir(), "ytclip-firefox-"));
  const args = ["--headless", "--no-remote", "--remote-debugging-port", "0"];
  const browser = spawn("firefox", [...args, "--profile", profile], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const stopped = new Promise((resolve) => browser.once("close", resolve));
  const kill = () => browser.kill();
  process.once("exit", kill);
  const close = async () => {
    kill();
    await stopped;
    process.off("exit", kill);
    await rm(profile, { recursive: true });
  };
  try {
    const page = await connect(await address(browser));
    return { ...page, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function address(browser) {
  return new Promise((resolve, reject) => {
    let output = "";
    browser.once("error", reject);
    browser.once("close", () => reject(Error(`Firefox stopped: ${output}`)));
    setTimeout(() => reject(Error("Firefox did not start")), 20000).unref();
    browser.stderr.on("data", (data) => {
      output += data;
      const match = output.match(/WebDriver BiDi listening on (ws:\S+)/);
      if (match) resolve(match[1]);
    });
  });
}

async function connect(url) {
  const socket = new WebSocket(`${url}/session`);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(Error("Could not connect to Firefox"));
  });
  const replies = new Map();
  const errors = [];
  const dialogs = [];
  let nextId = 0;
  let answer;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.type !== "event") {
      const { resolve, reject } = replies.get(message.id);
      replies.delete(message.id);
      if (message.type === "success") resolve(message.result);
      else reject(Error(message.message));
    } else if (message.method === "log.entryAdded") {
      if (message.params.level === "error") errors.push(message.params.text);
    } else if (message.method === "browsingContext.userPromptOpened") {
      dialogs.push(message.params.message);
      send("browsingContext.handleUserPrompt", {
        context,
        accept: answer !== undefined,
        userText: answer,
      });
    }
  };

  function send(method, params) {
    const id = ++nextId;
    socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      replies.set(id, { resolve, reject });
    });
  }

  await send("session.new", {
    capabilities: {
      alwaysMatch: { unhandledPromptBehavior: { default: "ignore" } },
    },
  });
  // Pages without focus cannot enter fullscreen. Firefox's start page is
  // privileged, so use another tab.
  const { context } = await send("browsingContext.create", { type: "tab" });
  await send("browsingContext.activate", { context });
  await send("session.subscribe", {
    events: ["log.entryAdded", "browsingContext.userPromptOpened"],
  });

  /** Run a function in the page. Arguments are JSON, the result can be a node. */
  async function run(callback, ...args) {
    const { result, exceptionDetails } = await send("script.callFunction", {
      functionDeclaration: `async (args) => {
        const result = await (${callback})(...JSON.parse(args));
        return result instanceof Node ? result : JSON.stringify(result);
      }`,
      arguments: [{ type: "string", value: JSON.stringify(args) }],
      target: { context },
      awaitPromise: true,
    });
    if (exceptionDetails) throw Error(exceptionDetails.text);
    if (result.type === "node") return { sharedId: result.sharedId };
    return result.value && JSON.parse(result.value);
  }

  /** Wait until a function returns something truthy in the page. */
  async function wait(callback, ...args) {
    const deadline = Date.now() + TIMEOUT;
    while (Date.now() < deadline) {
      const result = await run(callback, ...args);
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw Error(`Timed out: ${callback} ${JSON.stringify(args)}`);
  }

  /** Move the pointer to the middle of a node and do something there. */
  async function hover({ sharedId }, ...then) {
    const origin = { type: "element", element: { sharedId } };
    const actions = [{ type: "pointerMove", x: 0, y: 0, origin }, ...then];
    const mouse = { type: "pointer", id: "mouse", actions };
    await send("input.performActions", { context, actions: [mouse] });
  }

  /** Press the middle of a node and release after moving to the right. */
  async function drag(node, x) {
    const last = Math.sign(x);
    await hover(
      node,
      { type: "pointerDown", button: 0 },
      { type: "pointerMove", x: x - last, y: 0, origin: "pointer" },
      { type: "pointerMove", x: last, y: 0, origin: "pointer" },
      { type: "pointerUp", button: 0 },
    );
  }

  return {
    errors,
    dialogs,
    run,
    wait,
    hover,
    drag,
    open(url) {
      errors.length = 0;
      const until = { context, url, wait: "complete" };
      return send("browsingContext.navigate", until);
    },
    /** Text to enter in the next dialogs. Without it, they are cancelled. */
    answer: (text) => (answer = text),
    /** Click the middle of a node, like a user. */
    click: (node) => drag(node, 0),
    /** Press keys together, such as "Alt", "c". */
    async press(...names) {
      const values = names.map((name) => KEYS[name] ?? name);
      const actions = [
        ...values.map((value) => ({ type: "keyDown", value })),
        ...values.reverse().map((value) => ({ type: "keyUp", value })),
      ];
      const keyboard = { type: "key", id: "keyboard", actions };
      await send("input.performActions", { context, actions: [keyboard] });
    },
    async type(text) {
      const actions = [...text].flatMap((value) => [
        { type: "keyDown", value },
        { type: "keyUp", value },
      ]);
      const keyboard = { type: "key", id: "keyboard", actions };
      await send("input.performActions", { context, actions: [keyboard] });
    },
  };
}
