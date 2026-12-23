/** Self-contained styles: no web fonts, no images, light and dark from the reader's own setting. */
export const MORNING_REPORT_CSS = `
  :root {
    color-scheme: light dark;
    --paper: #ffffff; --raise: #f1f5f3; --ink: #0d1f1b; --soft: #4c5f5a; --rule: #d3dcd9;
    --link: #00604f; --pass: #00604f; --stop: #b3311c; --warn: #7a4a00; --bar: #00705f;
    --field: #00463c; --on: #ffffff; --on-soft: #b9d3cb; --track: #e6f5c8; --alarm: #ff6f59; --alarm-text: #ff9a88;
    --sign: Bahnschrift, "DIN Alternate", "Avenir Next", "Segoe UI", system-ui, sans-serif;
    --mono: ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --paper: #0a1412; --raise: #14211e; --ink: #eaf3ef; --soft: #a3b8b1; --rule: #2a3c37;
      --link: #8fe0c8; --pass: #8fe0c8; --stop: #ff9a88; --warn: #f0c47e; --bar: #4fb39c; --field: #003a31;
    }
  }
  * { box-sizing: border-box; min-width: 0; }
  [hidden] { display: none !important; }
  html { -webkit-text-size-adjust: 100%; scroll-padding-top: 24px; }
  body { margin: 0; background: var(--paper); color: var(--ink); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; font-variant-numeric: tabular-nums; }
  .wrap { max-width: 1200px; margin: 0 auto; padding: 0 16px; overflow-wrap: anywhere; }
  a { color: var(--link); text-underline-offset: 3px; }
  :focus-visible { outline: 3px solid currentColor; outline-offset: 3px; }
  h1, h2, h3, h4, p { margin: 0; }
  h1, h2 { font-family: var(--sign); font-weight: 700; text-wrap: balance; overflow-wrap: break-word; }
  h1 { font-size: clamp(34px, 5vw, 52px); line-height: 1.05; letter-spacing: -0.01em; }
  h2 { font-size: clamp(23px, 3vw, 30px); line-height: 1.15; }
  h3 { font-size: 16px; line-height: 1.35; }
  code, pre { font-family: var(--mono); font-size: 13px; }
  small, .small { font-size: 13px; }
  .muted, .note, .subline, .missing { color: var(--soft); }
  .note, .subline { font-size: 15px; max-width: 80ch; margin-top: 12px; }
  .wrap > section { margin-top: 72px; }
  .wrap > #queue { margin-top: 28px; }

  .field { background: var(--field); color: var(--on); padding-bottom: 40px; }
  .field a { color: inherit; }
  .masthead { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 24px; padding: 18px 0; font-size: 14px; color: var(--on-soft); }
  .masthead strong { color: var(--on); }
  .verdict { display: grid; gap: 28px; padding: 20px 0 8px; }
  .verdict p { font-size: 18px; max-width: 54ch; margin-top: 16px; }
  .verdict .facts { font-size: 15px; color: var(--on-soft); margin-top: 10px; max-width: none; }
  .stop { background: var(--alarm); color: #240a05; padding: 18px 20px 20px; align-self: start; }
  .stop h2 { font-size: 24px; }
  .verdict .stop p { font-size: 15px; margin: 8px 0 10px; }
  .stop a { font-weight: 700; }

  .evidence-line { color: var(--on-soft); font-size: 15px; max-width: 110ch; }
  .field .note { color: var(--on-soft); }
  .board-head, .gates { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .board-head { margin-top: 24px; font-size: 14px; color: var(--on-soft); padding-bottom: 8px; }
  .board-head span { padding-right: 12px; }
  .board-head b { display: block; color: var(--on); font-size: 16px; line-height: 1.3; }
  .board-head .head-bad b { color: var(--alarm-text); }
  .board-head small { display: none; }
  .candidate-card { padding-top: 14px; }
  .card-title { font: 700 17px/1.35 var(--sign); }
  .card-title a { white-space: nowrap; }
  .card-title .line { color: var(--on-soft); font-weight: 400; }
  .card-rule { color: var(--on-soft); font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .card-why { font-size: 15px; margin-top: 10px; }
  .gates { list-style: none; margin: 10px 0 0; padding: 0; }
  .gate { position: relative; min-height: 64px; padding: 26px 8px 8px 0; font-size: 14px; line-height: 1.3; }
  .gate::before { content: ""; position: absolute; top: 13px; left: 0; right: 0; height: 6px; background: var(--track); }
  .gate-gap::before, .gate-bad::before { top: 0; bottom: 0; left: 8px; right: auto; width: 4px; height: auto; background: var(--on-soft); }
  .gate-bad::before { background: var(--alarm); }
  .gate-gap, .gate-bad { padding-left: 22px; }
  .gate-wait::before { display: none; }
  .gate-said { min-height: 44px; }
  .gate-name, .gate-said .gate-value, .gate-said small { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .gate-value { font-weight: 600; }
  .gate-gap { padding-top: 8px; } .gate-wait, .gate-bad { padding-top: 8px; }
  .gate-wait .gate-value { color: var(--on-soft); font-weight: 400; }
  .gate-bad .gate-value { color: var(--alarm-text); }
  .gate small { display: none; color: var(--on-soft); }
  .evidence > summary { font-size: 14px; padding: 8px 0; width: max-content; }
  .sheet { background: var(--paper); color: var(--ink); padding: 20px; margin: 8px 0 20px; }
  .sheet a { color: var(--link); }
  .sheet .note { color: var(--soft); margin-top: 0; }
  .sheet .note + .note { margin-top: 8px; }
  .sheet > .card-actions:first-child, .sheet > .card-actions:first-child .action-buttons { margin-top: 0; }

  .also { padding: 28px 0; border-bottom: 1px solid var(--rule); }
  .also h2 { font-size: 20px; }
  .also ul { list-style: none; margin: 10px 0 0; padding: 0; display: grid; gap: 6px 40px; }
  .also a { display: inline-block; padding: 5px 0; }

  .bars { margin: 24px 0 0; display: grid; gap: 10px; }
  .bars div { display: grid; gap: 2px 16px; align-items: center; }
  .bars dt { color: var(--soft); }
  .bars dd { margin: 0; display: flex; align-items: center; gap: 12px; }
  .bars dd b { flex: none; }
  .bar { height: 26px; background: var(--bar); border-radius: 0 4px 4px 0; min-width: 3px; }
  .clock { position: relative; height: 52px; margin: 40px 0 34px; border-bottom: 2px solid var(--ink); }
  .clock-repair { position: absolute; bottom: 0; height: 26px; background: var(--bar); }
  .clock-pin { position: absolute; bottom: 0; width: 4px; margin-left: -2px; height: 52px; background: var(--alarm); }
  .tick { position: absolute; top: 58px; transform: translateX(-50%); font-size: 13px; color: var(--soft); }
  .tick::before { content: ""; position: absolute; left: 50%; top: -6px; height: 6px; border-left: 2px solid var(--ink); }
  .key { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 6px 28px; font-size: 15px; color: var(--soft); }
  .key i { display: inline-block; width: 14px; height: 14px; margin-right: 8px; vertical-align: -2px; background: var(--bar); }
  .key .key-pin { width: 4px; background: var(--alarm); }

  table { border-collapse: collapse; width: 100%; font-size: 15px; margin-top: 20px; }
  th, td { text-align: left; vertical-align: top; padding: 12px 20px 12px 0; border-bottom: 1px solid var(--rule); }
  thead th { color: var(--soft); font-weight: 400; }
  .drift td:nth-child(2) { width: 46%; }
  td small { display: block; color: var(--soft); }
  .rate { display: block; height: 14px; background: var(--raise); margin: 4px 0 6px; }
  .rate span { display: block; height: 100%; background: var(--alarm); }

  .disclosure, .record details { border-bottom: 1px solid var(--rule); padding: 12px 0; min-width: 0; }
  summary { cursor: pointer; font-weight: 600; }
  .record > details > summary { font-size: 18px; }
  .record section { margin-top: 20px; }
  .record section h2 { font: 600 18px/1.3 system-ui, sans-serif; }
  .record h3 { margin-top: 18px; }
  .panel { min-width: 0; padding: 12px 0; }
  .section-head { display: grid; gap: 8px; margin-bottom: 12px; }
  .detail-grid, .kpi-grid, .replay-compare { display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px 32px; margin-top: 16px; }
  .detail-box, .kpi-card, .replay-col { min-width: 0; }
  .detail-box h3 { margin-bottom: 6px; }
  .kpi-label, .kpi-sub, .kv-k { color: var(--soft); font-size: 13px; }
  .kpi-val { font-size: 21px; font-weight: 700; }
  .meter { height: 4px; background: var(--rule); margin-top: 8px; }
  .meter > span { display: block; height: 100%; background: var(--link); }
  .kv-list { display: grid; gap: 6px; font-size: 14px; margin-top: 6px; }
  .kv-list > div { display: flex; flex-wrap: wrap; gap: 2px 10px; }
  .kv-list > div > * { min-width: 0; }
  .pill-row, .source-chips { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; }
  .pill { font-size: 13px; font-weight: 700; }
  .mini-pill { font-size: 13px; color: var(--soft); }
  .badge-pass, .code-pass { color: var(--pass); } .badge-fail, .code-fail, .text-fail { color: var(--stop); }
  .badge-warn, .blockers-note { color: var(--warn); } .badge-action { color: var(--link); } .badge-draft, .badge-neutral { color: var(--soft); }
  .code-pre, .mono-excerpt { font-family: var(--mono); font-size: 13px; background: var(--raise); padding: 10px; overflow-x: auto; margin-top: 8px; }
  .event-list { padding-left: 20px; display: grid; gap: 8px; font-size: 14px; }
  .rejected-item { border-top: 1px solid var(--rule); padding: 12px 0; font-size: 14px; }
  .audit-box { margin-top: 16px; }
  .audit-title { font-weight: 700; }

  .filter-bar, .action-buttons, .drawer-btns { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
  .filter-btn, .btn { font: 600 14px/1.2 system-ui, sans-serif; min-height: 44px; padding: 10px 16px; border: 1px solid var(--soft); border-radius: 4px; background: var(--raise); color: var(--ink); cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; }
  .filter-btn.is-active, .btn-primary, .btn-approve { background: var(--ink); color: var(--paper); border-color: var(--ink); }
  .btn-reject { color: var(--stop); border-color: var(--stop); }
  .btn:hover:not(:disabled), .filter-btn:hover { border-color: var(--link); }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .card-actions { margin-top: 14px; display: grid; gap: 10px; }
  .confirm-drawer { background: var(--raise); border: 1px solid var(--soft); padding: 16px; display: grid; gap: 12px; }
  .drawer-title { font-weight: 700; }
  .warning-line { color: var(--warn); }
  .field-label { display: grid; gap: 6px; font-size: 14px; }
  .text-input { width: 100%; font: inherit; color: var(--ink); background: var(--paper); border: 1px solid var(--soft); border-radius: 4px; padding: 10px; }
  .check-row { display: flex; gap: 10px; align-items: flex-start; }
  .status-ok { color: var(--ink); } .status-err { color: var(--stop); }
  .is-target { animation: target 1.4s ease-out; }
  @keyframes target { from { box-shadow: 0 0 0 6px var(--alarm); } to { box-shadow: 0 0 0 6px transparent; } }
  footer { margin: 64px 0 48px; border-top: 1px solid var(--rule); padding-top: 14px; font-size: 14px; color: var(--soft); }

  @media (max-width: 639px) {
    .stack thead { display: none; }
    .stack tr { display: grid; padding: 12px 0; border-bottom: 1px solid var(--rule); }
    .stack th, .stack td { border: 0; padding: 3px 0; }
    .stack td::before { content: attr(data-l); display: block; font-size: 13px; color: var(--soft); }
  }
  @media (min-width: 640px) {
    .wrap { padding: 0 32px; }
    .also ul { grid-template-columns: repeat(2, minmax(0, max-content)); }
    .bars div { grid-template-columns: 200px minmax(0, 1fr); }
    .gate small, .board-head small { display: block; }
    tbody th { white-space: nowrap; }
    .detail-grid, .kpi-grid, .replay-compare { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (min-width: 1024px) {
    .verdict { grid-template-columns: minmax(0, 7fr) minmax(0, 5fr); gap: 64px; }
    .board-head { margin-left: 350px; }
    .candidate-card { display: grid; grid-template-columns: 350px minmax(0, 1fr); padding-top: 0; }
    .candidate-card > .gates { margin: 0; }
    .card-name { padding: 4px 16px 40px 0; }
    .candidate-card > .card-why, .candidate-card > .evidence, .candidate-card > .sheet { grid-column: 1 / -1; }
    .candidate-card > .evidence { margin-top: -38px; position: relative; pointer-events: none; }
    .candidate-card > .evidence > * { pointer-events: auto; }
    .candidate-card > .evidence > summary { padding: 0 0 16px; }
    .gate { min-height: 72px; }
    .kpi-grid, .detail-grid-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
  @media (prefers-reduced-motion: no-preference) {
    html { scroll-behavior: smooth; }
    .gate-ok::before { transform-origin: left; animation: run 0.35s ease-out backwards; }
    .gate:nth-child(2)::before { animation-delay: 0.35s; } .gate:nth-child(3)::before { animation-delay: 0.7s; }
    @keyframes run { from { transform: scaleX(0); } }
  }
  @media (prefers-reduced-motion: reduce) { .is-target { animation: none; outline: 4px solid var(--alarm); } }
  @media print {
    .filter-bar, .card-actions { display: none; }
    .candidate-card, .stop, tr { break-inside: avoid; }
    * { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
  }
`;
