// Chooses the part of the video to clip, by dragging the ends of a bar or by
// typing times, and plays it meanwhile.

// How far the arrow keys seek, in seconds. This is the same as YouTube's.
const SEEK = 5;

// Other nodes can be above the bar, and the Clip button next to the times. The
// last function handles letters and returns whether it knows them.
function createTrimmer(above, clipButton, press) {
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
  const playButton = action(
    { id: "ytclip-preview", title: "Preview (P)", onclick: play },
    icon("M7 5v14l11-7z"),
    length,
  );
  const node = element(
    "div",
    { id: "ytclip-trimmer", popover: "manual" },
    ...above,
    element("div", { id: "ytclip-bar" }, track, handle("start"), handle("end")),
    element(
      "div",
      { id: "ytclip-times" },
      fields.start,
      "–",
      fields.end,
      playButton,
      clipButton,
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
        "Shift with Left and Right moves the video by 5 seconds. " +
        `${key} moves the ${edge} to the playback position, with Shift exactly`,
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
        // The browser has its own, for example to select text.
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        const direction = { ArrowUp: 1, ArrowDown: -1 }[event.key];
        if (direction) {
          event.preventDefault();
          node.onchange();
          const step = event.shiftKey ? 0.1 : 1;
          slide(edge, selection[edge] + direction * step);
        }
        const side = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (side && event.shiftKey) {
          // Without Shift, they move the cursor.
          event.preventDefault();
          const time = preview.playhead() + side * SEEK;
          preview.seek(clamp(time, 0, selection.duration));
        }
        if (event.key === " ") {
          // Times have no spaces, so this does the same as everywhere else.
          event.preventDefault();
          if (!event.repeat) preview.toggle();
        }
        // Times have no letters either.
        if (press(event)) event.preventDefault();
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

  // Move one end to the playback position, exactly or to a whole second with
  // that moment in the clip.
  function moveHere(edge, exactly) {
    if (!selection) return;
    const round = edge === "start" ? Math.floor : Math.ceil;
    const now = preview.playhead();
    const time = exactly ? now : round(now);
    // The other end can still be half typed. This can move the video.
    fields[edge === "start" ? "end" : "start"].onchange();
    move(edge, time);
  }

  // Play the clip from its start.
  function play() {
    if (!selection) return;
    // Only the field with the focus can be half typed.
    const focused = (field) => field === document.activeElement;
    Object.values(fields).find(focused)?.onchange();
    preview.start();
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
    // The length alone would be its name.
    playButton.ariaLabel = `Preview, ${length.textContent}`;
  }

  function open(now, videoDuration) {
    // The clip must not end after the video, not even by a fraction.
    const duration = Math.floor(videoDuration * 1000) / 1000;
    const page = currentPage();
    selection = { ...suggestRange(now, duration), page, duration };
    preview = createPreview(selection);
    render();
  }

  // Follow the video.
  function update(event) {
    if (!preview?.matches()) return;
    preview.update(event);
    place("--now", preview.playhead());
  }

  function close() {
    selection = null;
    preview = null;
    // Firefox would keep the focus in a hidden field and type the next key there.
    if (node.contains(document.activeElement)) document.activeElement.blur();
  }

  return {
    node,
    open,
    update,
    moveHere,
    play,
    close,
    // Whether the selection belongs to the video in the player.
    matches: () => Boolean(preview?.matches()),
    get selection() {
      return selection;
    },
  };
}
