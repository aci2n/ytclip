// Chooses the part of the video to clip, by dragging the ends of a bar or by
// typing times, and plays it meanwhile.
import { action, element, icon, keepFocus } from "./dom.js";
import { createPreview } from "./preview.js";
import {
  LONGEST,
  clamp,
  edgeLimits,
  formatTime,
  moveEdge,
  parseTime,
  roundTime,
  suggestRange,
  viewAround,
} from "./range.js";
import { currentPage } from "./youtube.js";

// Other nodes can be above the bar, and other buttons next to the times.
export function createTrimmer(above, buttons) {
  // While open, the chosen start and end, the page and duration of the video,
  // the view of it in the bar, and whether something there is held.
  let selection = null;
  let preview = null;

  const track = element(
    "div",
    { id: "ytclip-track", onmousedown: keepFocus },
    element("div", { id: "ytclip-selected" }),
    element("div", { id: "ytclip-playhead" }),
  );
  draggable(track, {
    take({ offsetX }) {
      const time = selection.view.from + offsetX * secondsPerPixel();
      preview.seek(time);
      return time;
    },
    move: (time) => preview.seek(time),
  });
  const fields = { start: field("start", "S"), end: field("end", "E") };
  const length = element("span");
  const node = element(
    "div",
    { id: "ytclip-trimmer", hidden: true },
    ...above,
    element("div", { id: "ytclip-bar" }, track, handle("start"), handle("end")),
    element(
      "div",
      { id: "ytclip-times" },
      fields.start,
      "–",
      fields.end,
      action(
        {
          id: "ytclip-preview",
          title: "Preview",
          onclick: () => preview.start(),
        },
        icon("M7 5v14l11-7z"),
        length,
      ),
      ...buttons,
    ),
  );

  function handle(edge) {
    const node = element("div", {
      className: `ytclip-handle ytclip-${edge}`,
      onmousedown: keepFocus,
    });
    draggable(node, {
      take() {
        show(edge);
        return selection[edge];
      },
      move: (time) => slide(edge, Math.round(time)),
      drop: () => show(edge),
    });
    return node;
  }

  function field(edge, key) {
    const node = element("input", {
      ariaLabel: `Clip ${edge}`,
      title:
        `Clip ${edge}, such as 1:23 or 1:23.5. ` +
        "Up and Down move it by 1 second, with Shift by 0.1. " +
        `${key} moves it to the playback position`,
      onchange() {
        // A video that was left behind can still have a time half typed.
        if (!selection) return;
        const time = parseTime(node.value);
        if (!Number.isNaN(time)) move(edge, time);
        render();
      },
      onkeydown(event) {
        // In fullscreen, YouTube's player around this has its own shortcuts.
        event.stopPropagation();
        const direction = { ArrowUp: 1, ArrowDown: -1 }[event.key];
        if (direction) {
          event.preventDefault();
          node.onchange();
          const step = event.shiftKey ? 0.1 : 1;
          slide(edge, selection[edge] + direction * step);
        }
        if (event.key === " ") {
          // Times have no spaces, so this does the same as everywhere else.
          event.preventDefault();
          if (!event.repeat) preview.toggle();
        }
        if (event.key === "Escape") render();
        if (["Enter", "Escape"].includes(event.key)) node.blur();
      },
    });
    return node;
  }

  // Let the pointer take something on the bar and move it to other times.
  function draggable(node, { take, move, drop }) {
    node.onpointerdown = (down) => {
      if (down.button !== 0) return;
      // This also takes over a time that is still being typed.
      keepFocus(down);
      preview.hold();
      selection.held = true;
      const taken = take(down);
      node.setPointerCapture(down.pointerId);
      node.onpointermove = ({ clientX }) => {
        if (!selection || clientX === down.clientX) return;
        const { from, to } = selection.view;
        const time = taken + (clientX - down.clientX) * secondsPerPixel();
        move(clamp(time, from, to));
      };
      node.onlostpointercapture = () => {
        node.onpointermove = null;
        if (!selection) return;
        selection.held = false;
        preview.release();
        drop?.();
      };
    };
  }

  // Move one end as far as the other one allows.
  function slide(edge, time) {
    const limits = edgeLimits(selection, edge, selection.duration);
    move(edge, clamp(time, ...limits));
  }

  // Move one end anywhere. The other one can follow.
  function move(edge, time) {
    if (time === selection[edge]) return;
    const moved = moveEdge(selection, edge, time, selection.duration);
    Object.assign(selection, moved);
    show(edge);
  }

  // Move one end to the playback position, with that moment in the clip.
  function moveHere(edge) {
    if (!selection) return;
    const round = edge === "start" ? Math.floor : Math.ceil;
    move(edge, round(preview.playhead()));
  }

  function show(edge) {
    preview.show(edge);
    render();
  }

  function secondsPerPixel() {
    const { from, to } = selection.view;
    return (to - from) / track.clientWidth;
  }

  // Tell the stylesheet where a time is on the bar.
  function place(name, time) {
    const { from, to } = selection.view;
    const position = (100 * (time - from)) / (to - from);
    node.style.setProperty(name, `${position}%`);
  }

  function render() {
    const { start, end, duration, view, held } = selection;
    // The bar must not move under the pointer.
    if (!held) selection.view = viewAround(selection, duration, view);
    place("--start", start);
    place("--end", end);
    fields.start.value = formatTime(start);
    fields.end.value = formatTime(end);
    const seconds = roundTime(end - start);
    length.textContent = `${seconds} s${seconds === LONGEST ? " max" : ""}`;
  }

  function open(now, videoDuration) {
    // The clip must not end after the video, not even by a fraction.
    const duration = Math.floor(videoDuration * 1000) / 1000;
    const page = currentPage();
    selection = { ...suggestRange(now, duration), page, duration };
    preview = createPreview(selection, now);
    node.hidden = false;
    render();
  }

  // Follow the page and the video.
  function update(event) {
    if (!selection) return;
    if (currentPage() !== selection.page) return close();
    if (!preview.matches()) return;
    preview.update(event);
    place("--now", preview.playhead());
  }

  function close() {
    preview.undo();
    selection = null;
    preview = null;
    node.hidden = true;
  }

  return {
    node,
    open,
    update,
    moveHere,
    close,
    // Whether the selection belongs to the video in the player.
    matches: () => Boolean(preview?.matches()),
    get selection() {
      return selection;
    },
  };
}
