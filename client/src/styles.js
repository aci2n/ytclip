// IDs outrank YouTube's own rules, whichever load first.
const ClipStyles = `
  #ytclip-button {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    vertical-align: top;
    anchor-name: --ytclip;
  }

  #ytclip-button:disabled,
  #ytclip-trimmer > [inert] {
    opacity: 0.4;
  }

  #ytclip-button svg {
    width: 24px;
    height: 24px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  #ytclip-button[hidden],
  #ytclip-badge:empty,
  #ytclip-problem:empty,
  #ytclip-refusal:empty,
  #ytclip-trimmer[hidden] {
    display: none;
  }

  /* On the top right corner of the icon. YouTube's buttons have several sizes
     and cut off what does not fit. */
  #ytclip-badge {
    position: absolute;
    right: max(0px, 50% - 18px);
    bottom: calc(50% + 1px);
    box-sizing: border-box;
    min-width: 16px;
    padding: 0 4px;
    border-radius: 8px;
    background: #3ea6ff;
    color: #0f0f0f;
    font: bold 11px / 16px Roboto, Arial, sans-serif;
    text-align: center;
  }

  #ytclip-badge.ytclip-failed {
    background: #e00;
    color: #fff;
  }

  /* Above the button. Without it, or in old browsers, near the corner. */
  #ytclip-bubble {
    position: fixed;
    left: 16px;
    right: 16px;
    bottom: 80px;
    /* Only the default anchor is followed while the page scrolls. */
    position-anchor: --ytclip;
    position-visibility: always;
    right: anchor(right, 16px);
    bottom: calc(anchor(top, 0px) + 20px);
    z-index: 9999;
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: flex-end;
    color: #f1f1f1;
    color-scheme: dark;
    font: 14px Roboto, Arial, sans-serif;
    pointer-events: none;
  }

  #ytclip-bubble.ytclip-corner {
    right: 16px;
    bottom: 20px;
  }

  #ytclip-bubble > #ytclip-button {
    order: 1;
    width: 48px;
    height: 48px;
    border: 0;
    border-radius: 50%;
    background: #212121;
    color: inherit;
    cursor: pointer;
    pointer-events: auto;
  }

  #ytclip-trimmer {
    box-sizing: border-box;
    width: 480px;
    max-width: 100%;
    padding: 16px;
    border-radius: 20px;
    background: rgb(28 28 28 / 90%);
    pointer-events: auto;
  }

  #ytclip-refusal {
    margin-bottom: 12px;
  }

  /* A tooltip above the button, which the browser puts on top of everything.
     Percentages are of the space there. */
  #ytclip-list {
    position-anchor: --ytclip;
    position-area: top span-left;
    box-sizing: border-box;
    max-width: min(480px, 100vw);
    max-height: min(280px, 100% - 28px);
    margin: 0 0 20px;
    padding: 8px 6px 8px 16px;
    border: 0;
    border-radius: 12px;
    background: rgb(28 28 28 / 90%);
    color: inherit;
    pointer-events: auto;
  }

  #ytclip-list:popover-open {
    display: flex;
    flex-direction: column;
  }

  #ytclip-finished {
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  #ytclip-finished:not(:empty) {
    margin-bottom: 8px;
  }

  #ytclip-label {
    align-self: flex-end;
    margin-right: 10px;
  }

  .ytclip-clip {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 34px;
  }

  .ytclip-clip a {
    flex: 1;
    overflow: hidden;
    color: inherit;
    text-decoration: none;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ytclip-clip a:any-link:hover {
    text-decoration: underline;
  }

  .ytclip-clip span {
    color: #aaa;
    white-space: nowrap;
  }

  /* As wide as the buttons of a finished clip. */
  .ytclip-clip progress {
    box-sizing: border-box;
    width: 128px;
    margin: 0 10px 0 0;
    accent-color: #3ea6ff;
  }

  .ytclip-clip.ytclip-failed,
  #ytclip-problem,
  #ytclip-refusal {
    color: #ff8a80;
  }

  .ytclip-clip.ytclip-failed,
  #ytclip-problem {
    flex-wrap: wrap;
    padding: 8px 10px 8px 0;
  }

  /* The reason has its own line. */
  .ytclip-failed div {
    flex-basis: 100%;
  }

  /* "Copied" is wider than "Copy". */
  .ytclip-clip button {
    min-width: 66px;
  }

  /* The handles are outside of the selection, so leave space at both ends. */
  #ytclip-bar {
    position: relative;
    height: 40px;
    margin: 0 12px 12px;
    touch-action: none;
  }

  #ytclip-track {
    position: absolute;
    inset: 0;
    overflow: hidden;
    border-radius: 4px;
    background: rgb(255 255 255 / 15%);
    cursor: pointer;
  }

  #ytclip-selected,
  #ytclip-playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    pointer-events: none;
  }

  #ytclip-selected {
    left: var(--start);
    right: calc(100% - var(--end));
    background: rgb(62 166 255 / 45%);
  }

  #ytclip-playhead {
    left: var(--now);
    width: 2px;
    background: #fff;
    /* The position changes in steps. */
    transition: left 0.2s ease-out;
  }

  .ytclip-handle {
    position: absolute;
    top: 0;
    width: 12px;
    height: 100%;
    background: linear-gradient(#0f0f0f, #0f0f0f) center / 2px 14px no-repeat;
    background-color: #3ea6ff;
    cursor: ew-resize;
  }

  .ytclip-start {
    right: calc(100% - var(--start));
    border-radius: 6px 0 0 6px;
  }

  .ytclip-end {
    left: var(--end);
    border-radius: 0 6px 6px 0;
  }

  /* Handles are easier to hit than they look. */
  .ytclip-handle::before {
    content: "";
    position: absolute;
    inset: 0;
  }

  .ytclip-start::before {
    left: -8px;
  }

  .ytclip-end::before {
    right: -8px;
  }

  #ytclip-times {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  #ytclip-times input {
    box-sizing: border-box;
    width: 72px;
    padding: 6px 4px;
    border: 0;
    border-radius: 6px;
    background: rgb(255 255 255 / 10%);
    color: inherit;
    font: inherit;
    text-align: center;
  }

  #ytclip-length {
    margin: 0 auto 0 4px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  #ytclip-trimmer button,
  .ytclip-clip button {
    flex: none;
    padding: 6px 10px;
    border: 0;
    border-radius: 14px;
    background: none;
    color: inherit;
    font: inherit;
    text-decoration: none;
    cursor: pointer;
  }

  #ytclip-trimmer button:hover,
  .ytclip-clip button:hover {
    background: rgb(255 255 255 / 15%);
  }

  #ytclip-trimmer #ytclip-clip-button {
    background: #f1f1f1;
    color: #0f0f0f;
    font-weight: 500;
  }

  #ytclip-trimmer #ytclip-clip-button:hover {
    background: #d9d9d9;
  }
`;
