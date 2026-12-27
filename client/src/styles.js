// IDs outrank YouTube's own rules, whichever load first.
const ClipStyles = `
  #ytclip-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    vertical-align: top;
    anchor-name: --ytclip;
  }

  #ytclip-button:disabled {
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
  #ytclip-range[hidden],
  #ytclip-rows:empty {
    display: none;
  }

  /* Above the colors of YouTube's timeline and below its handle. */
  #ytclip-range {
    position: absolute;
    top: 0;
    z-index: 42;
    min-width: 3px;
    height: 100%;
    background: #3ea6ff;
    pointer-events: none;
  }

  /* Above the button, or in the corner without it or once it scrolls away. */
  #ytclip-rows {
    position: fixed;
    right: 16px;
    bottom: 20px;
    /* Only the default anchor is followed while the page scrolls. */
    position-anchor: --ytclip;
    right: anchor(right, 16px);
    bottom: calc(anchor(top, 0px) + 20px);
    position-try-fallbacks: --ytclip-corner;
    position-visibility: always;
    z-index: 9999;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 8px;
    color: #f1f1f1;
    font: 14px Roboto, Arial, sans-serif;
    pointer-events: none;
  }

  @position-try --ytclip-corner {
    right: 16px;
    bottom: 20px;
  }

  #ytclip-rows > * {
    pointer-events: auto;
  }

  #ytclip-rows > #ytclip-button {
    order: 1;
    width: 48px;
    height: 48px;
    border: 0;
    border-radius: 50%;
    background: #212121;
    color: inherit;
    cursor: pointer;
  }

  .ytclip-row {
    display: flex;
    align-items: center;
    gap: 4px;
    box-sizing: border-box;
    min-height: 40px;
    max-width: 400px;
    padding: 6px 16px;
    border-radius: 20px;
    background: rgb(28 28 28 / 90%);
  }

  .ytclip-row [role="timer"] {
    min-width: 36px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .ytclip-row button,
  .ytclip-row a {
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

  .ytclip-row a {
    color: #3ea6ff;
  }

  .ytclip-row > :last-child {
    margin-right: -10px;
  }

  .ytclip-row button:hover,
  .ytclip-row a:hover {
    background: rgb(255 255 255 / 15%);
  }

  .ytclip-row [role="timer"] + button {
    background: #f1f1f1;
    color: #0f0f0f;
    font-weight: 500;
  }

  .ytclip-row [role="timer"] + button:hover {
    background: #d9d9d9;
  }
`;
