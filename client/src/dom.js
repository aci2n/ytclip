// Nodes are made with DOM APIs, because YouTube rejects strings of HTML.
function element(tag, properties, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  node.append(...children);
  return node;
}

// Clicks with this on mousedown leave the focus to YouTube, whose shortcuts do
// not work on other focused controls. They only end typing.
function keepFocus(event) {
  event.preventDefault();
  const { activeElement } = document;
  if (activeElement?.matches("input, textarea, [contenteditable]")) {
    activeElement.blur();
  }
}

function action(textContent, properties) {
  return element("button", {
    type: "button",
    textContent,
    onmousedown: keepFocus,
    ...properties,
  });
}

function link(textContent, href, properties) {
  return element("a", {
    href,
    target: "_blank",
    rel: "noopener noreferrer",
    textContent,
    onmousedown: keepFocus,
    ...properties,
  });
}
