// The overlay's look. Tools are ink, the reviewer's words sit on paper, pins are proof magenta.
// Everything lives in a shadow root, so none of it leaks into the page or is styled by it.

export const CSS = `
:host{all:initial}
*,*::before,*::after{box-sizing:border-box}
.root{
  --ink:#15161B;--ink2:#23252D;--inkline:#3A3D47;--onink:#F5F5F2;--onink2:#A8ABB5;
  --paper:#FDFDFB;--line:#15161B;--text:#15161B;--muted:#5A5D68;--fill:#EFEFEA;--rule:#D9D9D2;
  --pin:#C8106E;--pinsoft:#FF7DBB;--green:#17794A;--greensoft:#7FDCA8;--grey:#73767F;--amber:#FFC53D;--ambersoft:#FFE9A8;
  --ui:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;
  --round:ui-rounded,'SF Pro Rounded',system-ui,-apple-system,'Segoe UI',sans-serif;
  --mono:ui-monospace,'SF Mono',Menlo,Consolas,monospace;
  --halo:0 0 0 2px #fff,0 3px 10px rgba(21,22,27,.35);
  --lift:0 14px 36px rgba(21,22,27,.28),0 2px 6px rgba(21,22,27,.18);
  position:fixed;inset:0;pointer-events:none;z-index:2147483647;
  font:14px/1.4 var(--ui);color:var(--text);text-align:left;letter-spacing:normal;
  -webkit-text-size-adjust:100%;
}
.root[hidden]{display:none}
.layer{position:absolute;inset:0;overflow:hidden;pointer-events:none}
button,textarea,input,select{font:inherit;color:inherit;margin:0}
button{cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation}
button:disabled{cursor:default;opacity:.5}
:focus-visible{outline:2px solid var(--pin);outline-offset:2px}
.ink :focus-visible{outline-color:#fff}
svg{flex:none;display:block}

/* catcher: swallows page input while a picking tool is active */
.catch{position:absolute;inset:0;pointer-events:auto;cursor:crosshair;touch-action:none}
.catch.move{cursor:grab}

/* puck */
.puck{position:absolute;width:48px;height:48px;pointer-events:auto;touch-action:none}
.puck-btn{width:48px;height:48px;border-radius:50%;border:0;padding:0;background:var(--pin);color:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 0 0 2px #fff,0 6px 16px rgba(21,22,27,.4)}
.puck.live .puck-btn{box-shadow:0 0 0 2px #fff,0 0 0 5px var(--amber),0 6px 16px rgba(21,22,27,.4)}
.badge{position:absolute;left:30px;height:20px;padding:0 6px 0 4px;border-radius:10px;color:#fff;font:700 12px/1 var(--round);display:flex;align-items:center;gap:2px;box-shadow:0 0 0 2px #fff;pointer-events:none;white-space:nowrap}
.badge.send{top:-8px;background:var(--ink)}
.badge.check{top:34px;background:var(--green)}

/* dock */
.dock{position:absolute;max-width:calc(100% - 16px);height:60px;padding:6px;border-radius:30px;background:var(--ink);color:var(--onink);box-shadow:0 0 0 1px rgba(255,255,255,.8),var(--lift);display:flex;align-items:center;gap:2px;pointer-events:auto;touch-action:none}
.dock button{height:44px;border:0;border-radius:22px;background:transparent;color:var(--onink);font:500 13px var(--ui);display:flex;align-items:center;gap:7px;padding:0 12px;white-space:nowrap}
.dock button:hover{background:var(--ink2)}
.dock button[aria-pressed="true"]{background:var(--paper);color:var(--text);font-weight:650}
.dock .key{font:500 11px var(--mono);color:var(--onink2)}
.dock button[aria-pressed="true"] .key{color:var(--muted)}
.dock .count{font:700 12px var(--round);color:var(--onink2)}
.dock .sep{width:1px;height:24px;background:var(--inkline);margin:0 4px;flex:none}
.dock .send{background:var(--pin);color:#fff;font-weight:650;padding:0 16px}
.dock .send:hover{background:#B00D60}
.dock .send:disabled{background:var(--ink2);color:var(--onink2);opacity:1}
.dock .icon{width:44px;padding:0;justify-content:center}
.dock .handle{width:48px;height:48px;border-radius:50%;padding:0;justify-content:center;background:var(--pin);color:#fff;margin-left:2px;box-shadow:0 0 0 2px var(--ink),0 0 0 3px rgba(255,255,255,.5);cursor:grab}
.dock .handle:hover{background:var(--pin)}
.livetag{height:28px;padding:0 10px 0 8px;margin:0 4px 0 6px;border-radius:14px;background:var(--amber);color:var(--ink);font:650 12px/1 var(--ui);white-space:nowrap;display:flex;align-items:center;gap:5px;flex:none}

/* phone: the dock becomes a sheet */
.sheet{position:absolute;left:0;right:0;bottom:0;padding:10px 16px calc(18px + env(safe-area-inset-bottom));border-radius:20px 20px 0 0;background:var(--ink);color:var(--onink);box-shadow:0 -14px 36px rgba(21,22,27,.3);display:flex;flex-direction:column;gap:12px;pointer-events:auto;touch-action:none}
.grabber{position:relative;flex:none;align-self:center;width:36px;height:5px;border-radius:3px;background:var(--inkline);border:0;padding:0}
/* A finger needs more than the bar it sees. */
.grabber::before{content:'';position:absolute;inset:-12px -72px}
.panel.sheetform>.grabber,.panel.sheetform>.head{touch-action:none}
.paper .grabber{background:#B9BAB3}
.tiles{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.tiles button{height:64px;border-radius:12px;border:0;background:var(--ink2);color:var(--onink);font:500 13px var(--ui);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px}
.tiles button:last-child:nth-child(3n+1){grid-column:1/-1}
.tiles button[aria-pressed="true"]{background:var(--paper);color:var(--text);font-weight:650}
.sheet .send{height:52px;border-radius:12px;border:0;background:var(--pin);color:#fff;font:650 15px var(--ui);display:flex;align-items:center;justify-content:center;gap:8px}
.sheet .send:disabled{background:var(--ink2);color:var(--onink2);opacity:1}
.sheet .foot{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12px;line-height:17px;color:var(--onink2)}
.sheet .foot button{flex:none;height:44px;padding:0 14px;border-radius:22px;border:1px solid var(--inkline);background:transparent;color:var(--onink);font:500 13px var(--ui);display:flex;align-items:center;gap:6px}

/* pins and outlines */
.pin{position:absolute;height:26px;padding:0 8px 0 6px;border-radius:13px 13px 13px 3px;border:2px solid var(--pin);background:var(--pin);color:#fff;box-shadow:var(--halo);font:700 13px/1 var(--round);display:flex;align-items:center;gap:3px;pointer-events:auto;white-space:nowrap}
.pin.draft{background:var(--paper);color:var(--pin);border-style:dashed}
.pin.claimed{background:var(--ink);border-color:var(--ink);color:var(--pinsoft)}
.pin.fixed{background:var(--green);border-color:var(--green);box-shadow:var(--halo),0 0 0 6px rgba(23,121,74,.22)}
.pin.accepted{height:20px;padding:0 5px;border-radius:10px 10px 10px 3px;border:1.5px solid var(--grey);background:var(--paper);color:var(--grey)}
.pin.lost{border-radius:13px;opacity:.85}
.pin.static{position:static;box-shadow:none;pointer-events:none}
.outline{position:absolute;border:2px solid var(--pin);border-radius:3px;box-shadow:0 0 0 1px #fff,inset 0 0 0 1px #fff;pointer-events:none}
.outline.dashed{border-style:dashed}
.outline.ghost{border-color:var(--grey);border-style:dashed}
.chip{position:absolute;white-space:nowrap;padding:4px 8px;border-radius:4px;background:var(--ink);color:var(--onink);font:500 11px/14px var(--mono);box-shadow:0 0 0 1px rgba(255,255,255,.85);pointer-events:none;max-width:calc(100% - 16px);overflow:hidden;text-overflow:ellipsis}
.handle-box{position:absolute;width:14px;height:14px;background:#fff;border:2px solid var(--pin);pointer-events:auto;touch-action:none}
.dropline{position:absolute;background:var(--pin);border-radius:2px;box-shadow:0 0 0 1px #fff;pointer-events:none}

/* paper slips: composer, tweak, thread */
.slip{position:absolute;width:328px;max-width:calc(100% - 16px);max-height:calc(100% - 100px);overflow:auto;padding:14px;border-radius:8px;background:var(--paper);color:var(--text);border:1.5px solid var(--line);box-shadow:var(--lift);display:flex;flex-direction:column;gap:12px;pointer-events:auto;overscroll-behavior:contain}
.slip.sheetform{left:0;right:0;bottom:0;top:auto;width:auto;max-width:none;max-height:78%;border-radius:20px 20px 0 0;border-width:1.5px 0 0;padding:10px 16px calc(18px + env(safe-area-inset-bottom))}
.head{display:flex;align-items:center;gap:8px;min-height:26px}
.head .title{font:650 15px var(--ui)}
.anchor{font:500 11px/14px var(--mono);color:var(--muted);overflow-wrap:anywhere;min-width:0}
.x{margin:-10px -10px -10px auto;width:44px;height:44px;border:0;background:transparent;display:flex;align-items:center;justify-content:center;padding:0;flex:none}
.seg{display:flex;padding:3px;border-radius:8px;background:var(--fill)}
.seg button{flex:1;height:38px;border-radius:6px;border:0;background:transparent;font:500 13px var(--ui)}
.seg button[aria-pressed="true"]{background:var(--ink);color:#fff;font-weight:650}
.field{display:flex;flex-direction:column;gap:6px}
.field label,.hint{font-size:12px;line-height:17px;color:var(--muted)}
textarea{width:100%;min-height:88px;padding:10px;border-radius:6px;border:1.5px solid var(--line);background:#fff;font:14px/1.45 var(--ui);resize:vertical}
textarea.small{min-height:56px;border:1px solid var(--grey)}
.touch textarea,.touch input,.touch select{font-size:16px}
.row{display:flex;gap:8px;align-items:center}
.btn{height:44px;padding:0 14px;border-radius:8px;border:1px solid var(--line);background:transparent;font:500 13px var(--ui);white-space:nowrap;display:flex;align-items:center;justify-content:center;gap:6px}
.btn.ink{border:0;background:var(--ink);color:#fff;font-weight:650}
.btn.green{border:0;background:var(--green);color:#fff;font-weight:650}
.btn.pink{border:0;background:var(--pin);color:#fff;font-weight:650}
.btn.small{height:32px;padding:0 10px;border-radius:6px;font-size:12px}
.grow{flex:1}.grow2{flex:2}
.toggle{height:32px;padding:0 10px;border-radius:6px;border:1px solid transparent;background:var(--fill);font:500 12px var(--ui);display:flex;align-items:center;gap:6px}
.toggle[aria-pressed="true"]{border-color:var(--line);background:#fff}
.livestrip{margin:0 -14px;padding:8px 14px;background:var(--ambersoft);color:var(--ink);font-size:12px;line-height:17px;display:flex;gap:8px;align-items:flex-start}
.sheetform .livestrip{margin:0 -16px;padding:8px 16px}
.group{display:flex;flex-direction:column;gap:8px}
.props{display:grid;grid-template-columns:1fr auto auto 84px;gap:8px;align-items:center}
.props label{font-size:13px;line-height:16px}
.props .was{font:500 12px var(--mono);color:var(--muted);text-align:right;text-decoration:line-through;max-width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.props .to{font-size:12px;color:var(--muted)}
.props input{height:36px;width:84px;padding:0 8px;border-radius:6px;border:1px solid var(--grey);background:#fff;font:500 13px var(--mono)}
.props input.changed{border:2px solid var(--pin)}
.props input.locked{border:2px solid var(--amber)}
.swatch{width:22px;height:22px;border-radius:5px;border:1px solid var(--grey);flex:none}

/* notes panel */
.panel{position:absolute;right:0;top:0;bottom:0;width:372px;max-width:100%;padding:20px 18px 16px;background:var(--paper);color:var(--text);border-left:1.5px solid var(--line);box-shadow:-18px 0 40px rgba(21,22,27,.18);display:flex;flex-direction:column;pointer-events:auto}
.panel.sheetform{left:0;top:12%;width:auto;border-left:0;border-top:1.5px solid var(--line);border-radius:20px 20px 0 0;padding:10px 16px calc(18px + env(safe-area-inset-bottom))}
.panel h2{margin:0;font:650 17px/22px var(--ui)}
.panel .sub{margin-top:2px;font-size:12px;line-height:16px;color:var(--muted);overflow-wrap:anywhere}
.filters{margin-top:8px;display:flex;gap:6px;flex-wrap:wrap}
.filters button{height:32px;padding:0 10px;border-radius:16px;border:1px solid #C9C9C2;background:transparent;font:500 12px var(--ui);display:flex;align-items:center;gap:6px}
.filters button[aria-pressed="true"]{border-color:var(--line);background:var(--line);color:#fff}
.filters b{font:700 12px var(--round)}
.list{margin-top:8px;flex:1;min-height:0;overflow:auto;overscroll-behavior:contain}
.note{width:100%;padding:12px 0;border:0;border-top:1px solid var(--rule);background:transparent;display:flex;gap:10px;text-align:left;align-items:flex-start}
.note .pincol{flex:none;width:46px;display:flex}
.note .body{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.note .top{display:flex;justify-content:space-between;gap:8px;font-size:12px;line-height:16px}
.note .kind{font-weight:650}
.status{color:var(--muted)}
.status.open{color:var(--pin);font-weight:650}
.status.fixed{color:var(--green);font-weight:650}
.note .text{font-size:13px;line-height:19px;overflow-wrap:anywhere}
.edits{font:500 11px/17px var(--mono);overflow-wrap:anywhere}
.edits span{color:var(--muted)}
.empty{padding:28px 0;font-size:13px;line-height:19px;color:var(--muted)}
.deliver{padding-top:12px;border-top:1.5px solid var(--line);display:flex;flex-direction:column;gap:8px}
.deliver label{font-size:12px;color:var(--muted)}
select{height:44px;padding:0 12px;border-radius:8px;border:1px solid var(--line);background:#fff;font:500 13px var(--ui);width:100%}
.deliver .btn{height:48px;font-size:14px}

/* thread */
.msg{font-size:13px;line-height:19px;overflow-wrap:anywhere;white-space:pre-wrap}
.msg .who{font-size:12px;color:var(--muted);white-space:normal}
.msg .who b{color:var(--text)}
.msg.agent{margin:0 -14px;padding:12px 14px;background:var(--fill)}
.sheetform .msg.agent{margin:0 -16px;padding:12px 16px}
.verdict{display:flex;gap:6px;align-items:flex-start;font-size:13px;line-height:19px;font-weight:650}
.verdict.ok{color:var(--green)}
.verdict.no{color:#8A5A00}
.shot{max-width:100%;max-height:140px;border:1px solid var(--rule);border-radius:4px;align-self:flex-start}

/* toasts */
.toasts{position:absolute;left:50%;top:16px;transform:translateX(-50%);display:flex;flex-direction:column;gap:8px;align-items:center;max-width:calc(100% - 16px);pointer-events:none}
.toast{padding:10px 14px;border-radius:8px;background:var(--ink);color:var(--onink);font:500 13px/18px var(--ui);box-shadow:0 0 0 1px rgba(255,255,255,.8),var(--lift);display:flex;gap:10px;align-items:center;pointer-events:none;max-width:100%}
.toast button,.toast a{pointer-events:auto;flex:none;height:32px;padding:0 10px;border-radius:6px;border:1px solid var(--inkline);background:var(--ink2);color:var(--onink);font:600 12px/30px var(--ui);text-decoration:none;display:inline-flex;align-items:center;gap:6px}
kbd{display:inline-block;min-width:22px;padding:0 6px;margin:0 2px;border-radius:5px;border:1px solid var(--inkline);background:var(--ink2);font:600 12px/22px var(--ui);text-align:center}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
@media (prefers-reduced-motion:no-preference){
  .dock,.puck,.slip,.panel,.sheet{animation:in .14s ease-out}
  .still{animation:none}
  .back{transition:transform .14s ease-out}
  @keyframes in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
}
`;
