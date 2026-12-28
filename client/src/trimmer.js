// Chooses the part of the video to clip, by dragging the ends of a bar or by
// typing times. A button plays that part from its start, and the video pauses at
// its end. Whenever this opens, the clips above are collapsed.
function createTrimmer(clips, ...buttons) {
  // How much of a clip to play again after its end moves, in seconds.
  const LEAD = 3;
  // YouTube plays the next video at the end of one. Pause before that, with
  // time for two updates of the playback position.
  const MARGIN = 0.5;
  // Nobody notices when less than this is skipped or played again, in seconds.
  const GAP = 0.5;

  // While open, the chosen start and end, the page and duration of the video,
  // the view of it in the bar, whether something is held, where the video is and
  // whether it is paused, and the same without the preview: resume and playing.
  let selection = null;
  // Where to go once the video has finished seeking.
  let destination = null;
  let frame;

  const track = element(
    "div",
    { id: "ytclip-track", onmousedown: keepFocus },
    element("div", { id: "ytclip-selected" }),
    element("div", { id: "ytclip-playhead" }),
  );
  const handles = { start: handle("start"), end: handle("end") };
  const fields = { start: field("start", "S"), end: field("end", "E") };
  const length = element("span", { id: "ytclip-length" });
  const preview = action(icon("M7 5v14l11-7z"), {
    id: "ytclip-preview",
    title: "Preview",
    onclick() {
      selection.paused = false;
      seek(selection.start);
      play();
    },
  });
  preview.append(length);
  const node = element(
    "div",
    { id: "ytclip-trimmer", hidden: true },
    clips,
    element("div", { id: "ytclip-bar" }, track, handles.start, handles.end),
    element(
      "div",
      { id: "ytclip-times" },
      fields.start,
      "–",
      fields.end,
      preview,
      ...buttons,
    ),
  );
  draggable(track, {
    take({ offsetX }) {
      const time = selection.view.from + offsetX * secondsPerPixel();
      seek(time);
      return time;
    },
    move: seek,
  });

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
        const time = ClipRange.parse(node.value);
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
          if (!event.repeat) playOrPause();
        }
        if (event.key === "Escape") render();
        if (["Enter", "Escape"].includes(event.key)) node.blur();
      },
    });
    return node;
  }

  // Let the pointer take something on the bar and move it to other times. The
  // video is paused until then, to show the frame at each time.
  function draggable(node, { take, move, drop }) {
    node.onpointerdown = (down) => {
      if (down.button !== 0) return;
      // This also takes over a time that is still being typed.
      keepFocus(down);
      const video = YouTube.video();
      const { paused } = video;
      video.pause();
      selection.held = true;
      const taken = take(down);
      node.setPointerCapture(down.pointerId);
      node.onpointermove = ({ clientX }) => {
        if (!selection || clientX === down.clientX) return;
        const { from, to } = selection.view;
        const time = taken + (clientX - down.clientX) * secondsPerPixel();
        move(ClipRange.clamp(time, from, to));
      };
      node.onlostpointercapture = () => {
        node.onpointermove = null;
        if (!selection) return;
        if (!paused) play();
        selection.held = false;
        drop?.();
      };
    };
  }

  function play() {
    // This fails if the video is paused again before it could start.
    YouTube.video().play().catch(() => {});
  }

  function playOrPause() {
    const video = YouTube.video();
    if (video.paused) play();
    else video.pause();
  }

  // Whether the player still shows the video that this was opened for. The
  // address changes before the video, and ads play in the same element.
  function matches() {
    const difference = YouTube.video()?.duration - selection.duration;
    return Math.abs(difference) < 1 && !YouTube.adPlaying();
  }

  function jump(time) {
    const last = selection.duration - 2 * MARGIN;
    if (matches()) {
      selection.position = Math.min(time, last);
      YouTube.video().currentTime = selection.position;
    }
    destination = null;
  }

  // Frames only appear once the video has finished seeking, so let it.
  function seek(time) {
    if (YouTube.video().seeking) destination = time;
    else jump(time);
  }

  // Move one end as far as the other one allows.
  function slide(edge, time) {
    const limits = ClipRange.limits(selection, edge, selection.duration);
    move(edge, ClipRange.clamp(time, ...limits));
  }

  // Move one end anywhere. The other one can follow.
  function move(edge, time) {
    if (time === selection[edge]) return;
    const { duration } = selection;
    const moved = ClipRange.move(selection, edge, time, duration);
    Object.assign(selection, moved);
    show(edge);
  }

  // Move one end to the playback position, with that moment in the clip.
  function moveHere(edge) {
    if (!selection) return;
    const round = edge === "start" ? Math.floor : Math.ceil;
    move(edge, round(playhead()));
  }

  // Go to the end that has changed or, to hear it, play what leads to it.
  function show(edge) {
    const { start, end, held, playing } = selection;
    // The video can have paused at the end of the clip.
    if (playing && !held) play();
    const lead = edge === "end" && !YouTube.video().paused;
    seek(lead ? Math.max(start, end - LEAD) : selection[edge]);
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
    if (!held) selection.view = ClipRange.view(selection, duration, view);
    place("--start", start);
    place("--end", end);
    fields.start.value = ClipRange.format(start);
    fields.end.value = ClipRange.format(end);
    const seconds = ClipRange.round(end - start);
    const full = seconds === ClipRange.longest ? " max" : "";
    length.textContent = `${seconds} s${full}`;
  }

  // Where the video is, or is about to go.
  function playhead() {
    return destination ?? YouTube.video().currentTime;
  }

  // The video's events come only about four times a second, so look at every
  // frame. Tabs in the background have none, where those events have to do.
  function draw() {
    update();
    if (!selection) return;
    if (matches()) place("--now", playhead());
    frame = requestAnimationFrame(draw);
  }

  function open(now, videoDuration) {
    // The clip must not end after the video, not even by a fraction.
    const duration = Math.floor(videoDuration * 1000) / 1000;
    const { paused } = YouTube.video();
    selection = {
      ...ClipRange.suggest(now, duration),
      duration,
      page: YouTube.page(),
      // After the end of the clip, this pauses the video at once.
      position: -Infinity,
      resume: now,
      paused,
      playing: !paused,
    };
    node.hidden = false;
    render();
    draw();
  }

  // Follow the video, and pause it at the end of the clip.
  function update(event) {
    if (!selection) return;
    if (YouTube.page() !== selection.page) return close();
    if (!matches()) return;
    const { currentTime, seeking, paused } = YouTube.video();
    if (destination !== null && !seeking) return jump(destination);
    const { end, duration, held, position, resume } = selection;
    // The preview sets this before it plays or pauses. This was the user.
    if (paused !== selection.paused && !held) {
      selection.paused = paused;
      selection.playing = !paused;
    }
    selection.position = currentTime;
    if (seeking || event?.type === "seeking") {
      // Likewise, it sets the position before it jumps.
      if (Math.abs(currentTime - position) > GAP) {
        selection.resume = currentTime;
        destination = null;
      }
      return;
    }
    // Everything since the last position was played.
    if (position < resume + GAP) {
      selection.resume = Math.max(resume, currentTime);
    }
    // The user can still play on from there, to look for another end.
    const last = Math.min(end, duration - MARGIN);
    if (!paused && position <= last && currentTime > last) {
      selection.paused = true;
      YouTube.video().pause();
    }
  }

  function close() {
    cancelAnimationFrame(frame);
    selection = null;
    destination = null;
    node.hidden = true;
    clips.open = false;
  }

  // Close, and undo what the preview did.
  function leave() {
    if (!selection) return;
    if (matches()) {
      update();
      const { position, resume, playing } = selection;
      if (Math.abs(position - resume) > GAP) jump(resume);
      if (playing) play();
      else YouTube.video().pause();
    }
    close();
  }

  return {
    node,
    open,
    update,
    matches,
    moveHere,
    close,
    leave,
    get selection() {
      return selection;
    },
  };
}
