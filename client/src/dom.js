// Nodes are made with DOM APIs, because YouTube rejects strings of HTML.
function element(tag, properties, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  node.append(...children);
  return node;
}

// Drawn on a grid of 24 by 24.
function icon(path) {
  const svg = "http://www.w3.org/2000/svg";
  const node = document.createElementNS(svg, "svg");
  const shape = document.createElementNS(svg, "path");
  node.setAttribute("viewBox", "0 0 24 24");
  shape.setAttribute("d", path);
  node.append(shape);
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

// A button whose clicks do that.
function action(properties, ...children) {
  return element(
    "button",
    { type: "button", onmousedown: keepFocus, ...properties },
    ...children,
  );
}
