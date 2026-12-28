// IDs outrank YouTube's own rules, whichever load first.
const ClipStyles = `
  #ytclip-button {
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
  }

  #ytclip-button[hidden],
  #ytclip-recent[hidden],
  #ytclip-refusal:empty,
  #ytclip-chips[hidden],
  #ytclip-trimmer[hidden] {
    display: none;
  }

  #ytclip-bubble,
  #ytclip-chips {
    z-index: 9999;
    display: flex;
    color: #f1f1f1;
    color-scheme: dark;
    font: 14px Roboto, Arial, sans-serif;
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
    flex-direction: column;
    gap: 8px;
    align-items: flex-end;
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
    color: #ff8a80;
  }

  /* Beside the buttons in YouTube's header. Only its search box shrinks. */
  #end:has(.ytclip-chip),
  #ytclip-chips,
  .ytclip-chip {
    flex-shrink: 0;
  }

  /* Without that header. */
  body > #ytclip-chips {
    position: fixed;
    left: 16px;
    bottom: 16px;
  }

  .ytclip-chip {
    display: flex;
    align-items: center;
    gap: 4px;
    box-sizing: border-box;
    min-height: 36px;
    max-width: min(400px, 40vw);
    margin-right: 8px;
    padding: 4px 16px;
    border-radius: 18px;
    background: #282828;
  }

  /* About four clips. */
  #ytclip-recent {
    max-height: 150px;
    margin-bottom: 12px;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .ytclip-clip {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 34px;
  }

  .ytclip-clip a {
    flex: 1;
    overflow: hidden;
    color: inherit;
    text-decoration: none;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ytclip-clip a:hover {
    text-decoration: underline;
  }

  .ytclip-clip span {
    color: #aaa;
    white-space: nowrap;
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
  .ytclip-chip a {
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

  .ytclip-chip a {
    margin-right: -10px;
    color: #3ea6ff;
  }

  #ytclip-trimmer button:hover,
  #ytclip-recent-button[aria-expanded="true"],
  .ytclip-chip a:hover {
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
