// Applied inside the panel's shadow root, isolated from YouTube's styles.
const ClipStyles = `
  /* Reset here: YouTube can still style the host, and its text styles inherit. */
  .root {
    all: initial;
    display: block;
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 9999;
    color: #f1f1f1;
    color-scheme: dark;
    font: 13px/1.4 Roboto, Arial, sans-serif;
  }

  [hidden] {
    display: none !important;
  }

  * {
    box-sizing: border-box;
  }

  button,
  input {
    height: 32px;
    padding: 0 12px;
    border: 1px solid transparent;
    border-radius: 8px;
    background: #3a3a3a;
    color: inherit;
    font: inherit;
  }

  button {
    cursor: pointer;
  }

  button:hover {
    background: #4d4d4d;
  }

  button:disabled {
    opacity: 0.5;
    cursor: default;
  }

  :focus-visible {
    outline: 2px solid #3ea6ff;
    outline-offset: 1px;
  }

  input {
    width: 100%;
    border-color: #4d4d4d;
    background: #121212;
    font-variant-numeric: tabular-nums;
  }

  .pill,
  .panel {
    border: 1px solid #4d4d4d;
    background: #212121;
    box-shadow: 0 4px 16px rgb(0 0 0 / 40%);
  }

  .pill {
    height: 36px;
    padding: 0 16px;
    border-radius: 18px;
    font-weight: 500;
  }

  .pill.busy {
    border-color: #3ea6ff;
  }

  .pill.ready,
  .pill.copied {
    border-color: #2ba640;
  }

  .pill.failed {
    border-color: #ff6b6b;
  }

  .panel {
    display: grid;
    gap: 12px;
    width: 320px;
    padding: 16px;
    border-radius: 12px;
  }

  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 15px;
    font-weight: 500;
  }

  .icon {
    flex: none;
    width: 28px;
    height: 28px;
    padding: 0;
    border-radius: 50%;
    background: transparent;
  }

  .times {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  .time {
    position: relative;
  }

  .time input {
    padding: 0 44px 0 8px;
  }

  /* Inside the end of the field. */
  .time button {
    position: absolute;
    right: 4px;
    bottom: 4px;
    height: 24px;
    padding: 0 6px;
    border-radius: 5px;
    font-size: 11px;
  }

  u {
    text-underline-offset: 2px;
  }

  .quick {
    display: grid;
    grid-template-columns: auto 1fr 1fr 1fr;
    align-items: center;
    gap: 8px;
  }

  .quick button {
    color: #f1f1f1;
  }

  .mode {
    display: grid;
    grid-template-columns: 1fr 1fr;
    padding: 2px;
    border-radius: 8px;
    background: #121212;
  }

  .mode label {
    position: relative;
    text-align: center;
  }

  .mode input {
    position: absolute;
    inset: 0;
    height: 100%;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }

  .mode span {
    display: block;
    padding: 5px;
    border-radius: 6px;
  }

  .mode input:checked + span {
    background: #3a3a3a;
    color: #f1f1f1;
  }

  .mode input:focus-visible + span {
    outline: 2px solid #3ea6ff;
  }

  label,
  .quick,
  .details,
  .history > summary {
    color: #aaa;
    font-size: 12px;
  }

  .time input {
    margin-top: 4px;
    color: #f1f1f1;
    font-size: 14px;
  }

  .setup {
    display: grid;
    gap: 8px;
    padding: 10px;
    border: 1px solid #3ea6ff;
    border-radius: 8px;
  }

  .actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  .primary {
    background: #f1f1f1;
    color: #0f0f0f;
    font-weight: 500;
  }

  .primary:hover {
    background: #d9d9d9;
  }

  .error {
    color: #ff8a8a;
  }

  .error:empty,
  .status:empty {
    display: none;
  }

  .history > summary {
    cursor: pointer;
  }

  .history > button {
    width: 100%;
    margin-top: 8px;
  }

  .recent {
    display: grid;
    gap: 8px;
    /* About three clips. */
    max-height: 200px;
    margin-top: 8px;
    overflow-y: auto;
  }

  .job {
    display: grid;
    gap: 6px;
    min-width: 0;
    padding: 8px 10px;
    border-radius: 8px;
    background: #2c2c2c;
  }

  .summary {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
  }

  .views {
    flex: none;
    color: #aaa;
    font-size: 12px;
  }

  .title {
    margin-right: auto;
    overflow: hidden;
    color: inherit;
    text-decoration: none;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .title:hover {
    text-decoration: underline;
  }

  .details {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 2px 10px;
    overflow-wrap: anywhere;
  }

  .details .error {
    flex-basis: 100%;
  }

  .range {
    flex: none;
    margin-right: auto;
    font-variant-numeric: tabular-nums;
  }

  .link {
    flex: none;
    height: auto;
    padding: 0;
    background: none;
    color: #3ea6ff;
    font: inherit;
    text-decoration: none;
  }

  .link:hover {
    background: none;
    text-decoration: underline;
  }

  progress {
    width: 100%;
    height: 4px;
    border: 0;
    border-radius: 2px;
    overflow: hidden;
    background: #4d4d4d;
    accent-color: #3ea6ff;
  }

  progress::-moz-progress-bar {
    background: #3ea6ff;
  }

  progress:indeterminate::-moz-progress-bar {
    background: transparent;
  }
`;
