// 静态内联矢量图标库 —— 零外部网络请求，仅消费受控静态路径数据
const SVG_NS = "http://www.w3.org/2000/svg";

const PATHS = {
  library: [
    ["rect", { x: "3", y: "3", width: "7", height: "7", rx: "1.8" }],
    ["rect", { x: "14", y: "3", width: "7", height: "7", rx: "1.8" }],
    ["rect", { x: "3", y: "14", width: "7", height: "7", rx: "1.8" }],
    ["rect", { x: "14", y: "14", width: "7", height: "7", rx: "1.8" }],
  ],
  sliders: [
    ["line", { x1: "4", y1: "6", x2: "20", y2: "6" }],
    ["line", { x1: "4", y1: "12", x2: "20", y2: "12" }],
    ["line", { x1: "4", y1: "18", x2: "20", y2: "18" }],
    ["circle", { cx: "9", cy: "6", r: "2" }],
    ["circle", { cx: "15", cy: "12", r: "2" }],
    ["circle", { cx: "10", cy: "18", r: "2" }],
  ],
  help: [
    ["circle", { cx: "12", cy: "12", r: "9" }],
    ["path", { d: "M9.3 9a2.8 2.8 0 0 1 5.3 1c0 1.8-2.6 2.3-2.6 4" }],
    ["circle", { cx: "12", cy: "17.2", r: "0.6", fill: "currentColor" }],
  ],
  sunMoon: [
    ["path", { d: "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" }],
  ],
  alert: [
    ["circle", { cx: "12", cy: "12", r: "9" }],
    ["line", { x1: "12", y1: "8", x2: "12", y2: "12.5" }],
    ["circle", { cx: "12", cy: "16", r: "0.6", fill: "currentColor" }],
  ],
  plus: [
    ["line", { x1: "12", y1: "5", x2: "12", y2: "19" }],
    ["line", { x1: "5", y1: "12", x2: "19", y2: "12" }],
  ],
  search: [
    ["circle", { cx: "11", cy: "11", r: "7" }],
    ["line", { x1: "20", y1: "20", x2: "16.2", y2: "16.2" }],
  ],
  user: [
    ["circle", { cx: "12", cy: "8", r: "4" }],
    ["path", { d: "M5 20a7 7 0 0 1 14 0" }],
  ],
  palette: [
    [
      "path",
      {
        d: "M12 3a9 9 0 0 0 0 18h1.4a2.1 2.1 0 0 0 1.5-3.6 1.7 1.7 0 0 1 1.3-2.9H18a3 3 0 0 0 3-3c0-4.7-4-8.5-9-8.5Z",
      },
    ],
    ["circle", { cx: "8", cy: "10", r: "1", fill: "currentColor" }],
    ["circle", { cx: "11.5", cy: "7.5", r: "1", fill: "currentColor" }],
    ["circle", { cx: "15.5", cy: "9.5", r: "1", fill: "currentColor" }],
  ],
  copy: [
    ["rect", { x: "9", y: "9", width: "11", height: "11", rx: "2" }],
    ["path", { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" }],
  ],
  upload: [
    ["path", { d: "M12 16V4" }],
    ["path", { d: "m7 9 5-5 5 5" }],
    ["path", { d: "M20 16v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2" }],
  ],
  check: [["path", { d: "M5 12.5 9.8 17 19 7.5" }]],
  trash: [
    ["path", { d: "M4 7h16" }],
    ["path", { d: "M9 7V4.6c0-.9.7-1.6 1.6-1.6h2.8c.9 0 1.6.7 1.6 1.6V7" }],
    ["path", { d: "M6.5 7 7.3 19c.1 1 .9 1.8 1.9 1.8h5.6c1 0 1.8-.8 1.9-1.8L17.5 7" }],
  ],
  eye: [
    ["path", { d: "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" }],
    ["circle", { cx: "12", cy: "12", r: "3" }],
  ],
  eyeOff: [
    ["path", { d: "M3 3l18 18" }],
    ["path", { d: "M10.6 10.6a2 2 0 0 0 2.8 2.8" }],
    ["path", { d: "M9.9 5.8A9.8 9.8 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a15.7 15.7 0 0 1-3.3 4.3" }],
    ["path", { d: "M6.4 6.4C4 8.2 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.5 0 2.9-.4 4.1-1" }],
  ],
  zoom: [
    ["circle", { cx: "11", cy: "11", r: "6.5" }],
    ["line", { x1: "20", y1: "20", x2: "15.8", y2: "15.8" }],
    ["line", { x1: "11", y1: "8.5", x2: "11", y2: "13.5" }],
    ["line", { x1: "8.5", y1: "11", x2: "13.5", y2: "11" }],
  ],
  arrowLeft: [["path", { d: "m14 7-5 5 5 5" }]],
  arrowRight: [["path", { d: "m10 7 5 5-5 5" }]],
  inbox: [
    ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "3" }],
    ["path", { d: "M3 13h4.5l1.8 2.5h5.4L16.5 13H21" }],
  ],
};

export function icon(name) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.85");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const [tag, attrs] of PATHS[name] || []) {
    const shape = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, v);
    svg.append(shape);
  }
  return svg;
}

export function hydrateIcons(root = document) {
  for (const holder of root.querySelectorAll("[data-icon]")) {
    const key = holder.getAttribute("data-icon");
    if (PATHS[key]) holder.replaceChildren(icon(key));
  }
}
