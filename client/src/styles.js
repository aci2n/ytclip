// IDs outrank YouTube's own rules, whichever load first.
const STYLES = `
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

  #ytclip-button svg,
  #ytclip-list svg {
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
  #ytclip-list:has(.ytclip-clip) #ytclip-empty,
  #ytclip-finished:has(+ #ytclip-more) > :nth-child(n + 11),
  #ytclip-finished:not(:has(> :nth-child(11))) + #ytclip-more,
  #ytclip-refusal:empty {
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

  /* Above the button. Firefox does not find it in the corner in fullscreen, so
     the defaults are its place there. */
  #ytclip-trimmer {
    inset: auto 16px 80px max(16px, 100% - 496px);
    /* Only the default anchor is followed while the page scrolls. */
    position-anchor: --ytclip;
    position-visibility: always;
    left: max(16px, anchor(right, calc(100% - 16px)) - 480px);
    right: anchor(right, 16px);
    bottom: calc(anchor(top, 68px) + 20px);
    box-sizing: border-box;
    width: auto;
    margin: 0;
    padding: 0 16px 16px;
    /* The image of a clip is beside it. */
    overflow: visible;
    border: 0;
    border-radius: 20px;
    background: rgb(28 28 28 / 90%);
    color: #f1f1f1;
    color-scheme: dark;
    font: 14px Roboto, Arial, sans-serif;
  }

  #ytclip-trimmer.ytclip-corner {
    left: max(16px, 100% - 496px);
    right: 16px;
    bottom: 20px;
  }

  /* Without YouTube's controls, in the corner. */
  #ytclip-button.ytclip-alone {
    position: fixed;
    right: 16px;
    bottom: 20px;
    z-index: 9999;
    width: 48px;
    height: 48px;
    border: 0;
    border-radius: 50%;
    background: #212121;
    color: #f1f1f1;
    cursor: pointer;
  }

  #ytclip-refusal {
    margin-bottom: 12px;
  }

  /* The clips are above the arrow, which stays under the pointer. */
  #ytclip-list {
    display: flex;
    flex-direction: column-reverse;
  }

  #ytclip-list summary {
    display: flex;
    justify-content: center;
    margin: 0 -16px 10px;
    color: #aaa;
    cursor: pointer;
  }

  /* At the top of the clipper, which has round corners. */
  #ytclip-list:not([open]) summary {
    border-radius: 20px 20px 0 0;
  }

  #ytclip-list summary:hover {
    background: rgb(255 255 255 / 10%);
  }

  #ytclip-list svg {
    height: 20px;
  }

  #ytclip-list[open] svg {
    rotate: 180deg;
  }

  #ytclip-list[open]::details-content {
    /* Half a row tells that there are more. */
    max-height: min(153px, var(--space, 100vh) - 48px);
    margin: 8px -10px 0 0;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  #ytclip-problem,
  #ytclip-empty {
    padding: 8px 0;
  }

  .ytclip-clip {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 34px;
  }

  /* Clips that have finished since the user last saw the list glow once. */
  .ytclip-new {
    border-radius: 6px;
    animation: ytclip-glow 1.5s ease-out;
  }

  @keyframes ytclip-glow {
    from {
      background: rgb(62 166 255 / 40%);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .ytclip-new {
      animation: none;
    }
  }

  .ytclip-clip a {
    flex: 1;
    overflow: hidden;
    color: inherit;
    text-decoration: none;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* As high as the row, so that the image stays while the pointer moves on. */
  .ytclip-clip a:any-link {
    line-height: 34px;
  }

  .ytclip-clip a:any-link:hover {
    text-decoration: underline;
  }

  /* Beside the trimmer, as far as there is space. The list is 16px inside of it
     and does not cut the image off. */
  .ytclip-clip img {
    position: absolute;
    right: calc(100% + 8px);
    bottom: 0;
    display: none;
    max-width: min(320px, var(--left) - 32px);
    max-height: 320px;
    border-radius: 12px;
  }

  .ytclip-clip a:hover ~ img[src] {
    display: block;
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

  .ytclip-failed,
  #ytclip-problem,
  #ytclip-refusal {
    color: #ff8a80;
  }

  .ytclip-failed {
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

  #ytclip-more {
    display: block;
    margin: 0 auto;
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
    /* Unlike overflow, this does not round the corners of the selection. */
    clip-path: inset(0);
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
    background: #3e6d95;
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
    left: -16px;
  }

  .ytclip-end::before {
    right: -16px;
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

  #ytclip-preview {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-right: auto;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  #ytclip-preview svg {
    width: 16px;
    height: 16px;
    fill: currentColor;
  }

  #ytclip-trimmer button {
    flex: none;
    padding: 6px 10px;
    border: 0;
    border-radius: 14px;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }

  #ytclip-trimmer button:hover {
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
