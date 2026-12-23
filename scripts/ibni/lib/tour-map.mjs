// The visual tour's map: components in columns, the numbered data flow between
// them, and a panel for whichever one the reader selects (decision 0031).
//
// GitHub's viewer runs no <script>, so selection is radio buttons and :has().
// Each radio sits inside the label it belongs to: selecting one focuses it, and
// a radio kept elsewhere would make the browser scroll the page to it.
//
// x is in thousandths of the map's width and y in pixels, so the map stretches
// with its frame. Every line is horizontal or vertical, which survives that
// uneven scaling; arrowheads and numbers are HTML placed on top for the same reason.
const WIDTH = 1000;
const NODE_HEIGHT = 104;
const HEADING = 40;
const TRACK = 16;
const MIN_GAP = 16;
// One line passing between two rows needs exactly this, so rows stay evenly spaced.
const ROW_GAP = TRACK * 2;
const GUTTERS = { 2: 240, 3: 130, 4: 90 };
const STATUS_LABELS = { new: "New", changed: "Changed", removed: "Removed", same: "Unchanged", outside: "Outside" };

const percent = (x) => `${(x / WIDTH * 100).toFixed(2)}%`;
const within = (value, [from, to]) => value >= Math.min(from, to) && value <= Math.max(from, to);

const thousands = (number) => number.toLocaleString("en-GB");
// A file's or a part's line counts, without the side that did not move.
export const lineCounts = ({ added, removed }) => [
  added || !removed ? `<span class="plus">+${thousands(added)}</span>` : "", removed ? `<span class="minus">−${thousands(removed)}</span>` : "",
].filter(Boolean).join(" ");

// How badly two vertical lines in one gutter cross when left stands left of
// right: each horizontal end that has to pass the other's vertical counts.
const crossings = (left, right) => right.leftEnds.filter((y) => within(y, left.span)).length
  + left.rightEnds.filter((y) => within(y, right.span)).length;

// Orders a gutter's vertical lines by swapping neighbours while that helps.
function untangle(segments) {
  const order = [...segments];
  for (let pass = 0; pass < order.length; pass += 1) {
    for (let index = 1; index < order.length; index += 1) {
      const [left, right] = [order[index - 1], order[index]];
      if (crossings(right, left) < crossings(left, right)) [order[index - 1], order[index]] = [right, left];
    }
  }
  return order;
}

// Where a step's number goes: on its own line, as far as it can be from where
// another line crosses, since a number on a crossing could belong to either.
function numberPosition(points, others) {
  const [[startX, startY], [endX, endY]] = points.length === 6 ? [points[2], points[3]] : [points[1], points[2]];
  const lines = others.flatMap((route) => route.points.slice(1).map((point, index) => [route.points[index], point]));
  const clearance = ([x, y]) => Math.min(...lines.map(([from, to]) => {
    if (startX === endX) return within(x, [from[0], to[0]]) && from[1] === to[1] ? Math.abs(y - from[1]) : Infinity;
    return within(y, [from[1], to[1]]) && from[0] === to[0] ? Math.abs(x - from[0]) : Infinity;
  }), 16);
  const spots = [0.5, 0.3, 0.7, 0.15, 0.85].map((share) => [startX + (endX - startX) * share, startY + (endY - startY) * share]);
  return spots.reduce((best, spot) => (clearance(spot) > clearance(best) ? spot : best));
}

// Places every component and routes every step. Returns nodes by id with their
// box, and per step its points, its number's position and the arrow's direction.
export function layoutMap(stages, steps) {
  const columns = stages.length;
  const gutter = GUTTERS[columns];
  const nodeWidth = (WIDTH - gutter * (columns - 1)) / columns;
  const rows = Math.max(...stages.map((stage) => stage.components.length));
  const nodes = new Map(stages.flatMap((stage, column) => stage.components.map((component, index) => [
    component.id, { column, row: index + Math.floor((rows - stage.components.length) / 2) },
  ])));

  const edges = steps.map((step, index) => {
    const [from, to] = [nodes.get(step.from), nodes.get(step.to)];
    const same = from.column === to.column;
    // A step within one column loops through the gutter beside it.
    const forward = same ? from.column < columns - 1 : to.column > from.column;
    const far = Math.abs(from.column - to.column) > 1;
    return {
      index, from, to, far,
      exit: forward ? "right" : "left",
      enter: same === forward ? "right" : "left",
      exitGutter: forward ? from.column : from.column - 1,
      enterGutter: same ? (forward ? from.column : from.column - 1) : (forward ? to.column - 1 : to.column),
      // A step that passes over a column runs between two rows, never behind a box.
      channel: Math.min(from.row, to.row),
    };
  });

  const channels = Array.from({ length: rows }, (_, row) => edges.filter((edge) => edge.far && edge.channel === row));
  const tops = [];
  let height = HEADING;
  for (let row = 0; row < rows; row += 1) {
    tops.push(height);
    height += NODE_HEIGHT;
    channels[row].forEach((edge, track) => { edge.channelY = height + TRACK * (track + 1); });
    const space = channels[row].length ? TRACK * (channels[row].length + 1) : 0;
    height += row === rows - 1 ? space : Math.max(ROW_GAP, space);
  }

  for (const node of nodes.values()) {
    Object.assign(node, { x: node.column * (nodeWidth + gutter), y: tops[node.row], width: nodeWidth, height: NODE_HEIGHT });
    for (const side of ["left", "right"]) {
      const ends = edges.flatMap((edge) => [
        ...(edge.from === node && edge.exit === side ? [{ edge, key: "exitY", toward: edge.far ? edge.channel + 0.5 : edge.to.row }] : []),
        ...(edge.to === node && edge.enter === side ? [{ edge, key: "enterY", toward: edge.far ? edge.channel + 0.5 : edge.from.row }] : []),
      ]).sort((a, b) => a.toward - b.toward || a.edge.index - b.edge.index);
      ends.forEach(({ edge, key }, index) => { edge[key] = node.y + (NODE_HEIGHT * (index + 1)) / (ends.length + 1); });
    }
  }

  // Two ends almost level make a jog no longer than the number that covers it, so
  // the line looks broken. Level them where one end has room to move.
  const endsAt = (node, side) => edges.flatMap((edge) => [
    ...(edge.from === node && edge.exit === side ? [[edge, "exitY"]] : []),
    ...(edge.to === node && edge.enter === side ? [[edge, "enterY"]] : []),
  ]);
  for (const edge of edges.filter(({ far, from, to }) => !far && from.row === to.row)) {
    const move = (key, target, ends) => {
      const others = ends.filter(([other, otherKey]) => other !== edge || otherKey !== key).map(([other, otherKey]) => other[otherKey]);
      const fits = others.every((y) => Math.abs(y - target) >= MIN_GAP && (y < target) === (y < edge[key]));
      if (fits) edge[key] = target;
      return fits;
    };
    move("enterY", edge.exitY, endsAt(edge.to, edge.enter)) || move("exitY", edge.enterY, endsAt(edge.from, edge.exit));
  }

  for (let index = 0; index < columns - 1; index += 1) {
    const segments = [];
    for (const edge of edges) {
      const add = (key, start, end, startSide, endSide) => {
        const ends = [[start, startSide], [end, endSide]];
        segments.push({ edge, key, span: [start, end], leftEnds: ends.filter(([, side]) => side === "left").map(([y]) => y), rightEnds: ends.filter(([, side]) => side === "right").map(([y]) => y) });
      };
      // A box's right side is the gutter's left edge, and the other way round.
      const exitEnd = edge.exit === "right" ? "left" : "right";
      const enterEnd = edge.enter === "right" ? "left" : "right";
      if (!edge.far) {
        if (edge.exitGutter === index) add("exitX", edge.exitY, edge.enterY, exitEnd, enterEnd);
      } else {
        if (edge.exitGutter === index) add("exitX", edge.exitY, edge.channelY, exitEnd, enterEnd);
        if (edge.enterGutter === index) add("enterX", edge.channelY, edge.enterY, exitEnd, enterEnd);
      }
    }
    const left = nodeWidth + index * (nodeWidth + gutter);
    untangle(segments).forEach(({ edge, key }, track) => { edge[key] = left + (gutter * (track + 1)) / (segments.length + 1); });
  }

  const routes = edges.map((edge) => {
    const start = [edge.exit === "right" ? edge.from.x + nodeWidth : edge.from.x, edge.exitY];
    const end = [edge.enter === "right" ? edge.to.x + nodeWidth : edge.to.x, edge.enterY];
    const middle = edge.far
      ? [[edge.exitX, edge.exitY], [edge.exitX, edge.channelY], [edge.enterX, edge.channelY], [edge.enterX, edge.enterY]]
      : [[edge.exitX, edge.exitY], [edge.exitX, edge.enterY]];
    return { points: [start, ...middle, end], arrow: edge.enter === "right" ? "left" : "right" };
  });
  routes.forEach((route, index) => { route.badge = numberPosition(route.points, routes.filter((_, other) => other !== index)); });
  return { nodes, routes, height };
}

const viewOf = { component: (id) => `c-${id}`, step: (index) => `s-${index + 1}` };
const radio = (view, checked = false) => `<input type="radio" name="view" id="v-${view}"${checked ? " checked" : ""}>`;

// text escapes prose and code renders a list of excerpts; the caller owns both.
// elsewhere names the changed files no part covers: { name, added, removed }.
export function renderMap({ stages, steps, elsewhere, text, code }) {
  const { nodes, routes, height } = layoutMap(stages, steps);
  const components = new Map(stages.flatMap((stage) => stage.components.map((component) => [component.id, component])));
  const name = (id) => text(components.get(id).name);
  // The views that light an element: its own, and those of its neighbours.
  const stepViews = (step, index) => [viewOf.step(index), viewOf.component(step.from), viewOf.component(step.to)];
  const componentViews = (id) => [...new Set([viewOf.component(id), ...steps.flatMap((step, index) => (step.from === id || step.to === id ? stepViews(step, index) : []))])];
  const views = [...steps.map((_, index) => viewOf.step(index)), ...[...components.keys()].map(viewOf.component)];
  const lines = (list) => (list.length ? `<details class="peek"><summary>Show the code</summary>${code(list)}</details>` : "");

  // How much work each part took, drawn on the part: the longest bar is the part
  // with the most changed lines, and each bar splits into added and removed.
  const heaviest = Math.max(...[...components.values()].map(({ added, removed }) => added + removed));
  const weight = ({ added, removed }) => (added + removed
    ? `<i class="weight" style="width:${Math.max(3, ((added + removed) / heaviest) * 100).toFixed(1)}%;--added:${((added / (added + removed)) * 100).toFixed(1)}%"></i>` : "");
  const status = (component) => `${STATUS_LABELS[component.status]}${component.added + component.removed ? ` <span class="count">${lineCounts(component)}</span>` : ""}`;

  const node = (component) => {
    const { x, y, width, height: nodeHeight } = nodes.get(component.id);
    const view = viewOf.component(component.id);
    return `<label class="node ${component.status}" data-on="${componentViews(component.id).join(" ")}" style="left:${percent(x)};top:${y}px;width:${percent(width)};height:${nodeHeight}px">${radio(view)}<strong>${text(component.name)}</strong><small>${text(component.role)}</small><span class="status">${status(component)}</span>${weight(component)}</label>`;
  };
  const stepLink = (step, index, other) => `<li><label class="jump" for="v-${viewOf.step(index)}"><b class="number">${index + 1}</b><span>${text(step.carries)} <small>${other}</small></span></label></li>`;
  const traffic = (title, key, other, word, id) => {
    const items = steps.flatMap((step, index) => (step[key] === id ? [stepLink(step, index, `${word} ${name(step[other])}`)] : []));
    return items.length ? `<div><h4>${title}</h4><ul class="jumps">${items.join("")}</ul></div>` : "";
  };
  const componentPanel = (component) => `<div class="panel" data-panel="${viewOf.component(component.id)}">
<h3>${text(component.name)}</h3><p class="status">${status(component)}</p><p>${text(component.does)}</p>
${component.change ? `<p class="change"><strong>What changed:</strong> ${text(component.change)}</p>` : ""}
<div class="traffic">${traffic("Gets", "to", "from", "from", component.id)}${traffic("Sends", "from", "to", "to", component.id)}</div>
${lines(component.lines)}</div>`;
  // How much of the change the map draws: without that, a map of a small part
  // of the change reads as the whole of it. Each group has its own fill, so the
  // bar does not lean on colour.
  const mapped = [...new Set([...components.values()].flatMap((component) => component.changed))];
  const total = (files, key) => files.reduce((count, file) => count + (file[key] ?? 0), 0);
  const groups = [
    { name: "On the map", fill: "on", files: mapped, added: total(mapped, "added"), removed: total(mapped, "removed") },
    ...elsewhere.map((group) => ({ ...group, fill: group.name === "Tests" ? "tests" : "off" })),
  ].filter((group) => group.files.length);
  const moved = (group) => group.added + group.removed;
  const all = groups.reduce((count, group) => count + moved(group), 0);
  const overview = `<p>${groups[0]?.fill === "on" ? `The map draws ${thousands(moved(groups[0]))} of the ${thousands(all)} lines this pull request adds or removes.` : "None of the parts on the map changed."}</p>
${groups.length > 1 ? `<div class="share" aria-hidden="true">${groups.map((group) => `<i class="${group.fill}" style="flex-grow:${moved(group)}"></i>`).join("")}</div>` : ""}
<ul class="cover">${groups.map((group) => `<li><i class="${group.fill}"></i><span>${group.name}</span><small>${thousands(group.files.length)} ${group.files.length === 1 ? "file" : "files"}</small><span class="count">${lineCounts(group)}</span></li>`).join("")}</ul>`;
  // The steps are a row of numbers with the button that walks them at its end.
  // A label focuses its radio, and the browser scrolls to a focused control it
  // cannot see: kept in one row, the button's target is always beside it, so the
  // page holds still and the walk is one repeated click in one place.
  const next = (view, target, label) => `<label class="next" data-panel="${view}" for="v-${target}">${label}</label>`;
  const stepPanel = (step, index) => `<div class="panel" data-panel="${viewOf.step(index)}">
<h3><b class="number">${index + 1}</b><span>${text(step.carries)}</span></h3>
<p class="route"><label for="v-${viewOf.component(step.from)}">${name(step.from)}</label> <span aria-label="to">→</span> <label for="v-${viewOf.component(step.to)}">${name(step.to)}</label></p>
<p>${text(step.says)}</p>
${lines(step.lines)}</div>`;

  return `<style>
${views.map((view) => `.explorer:has(#v-${view}:checked) .map [data-on~="${view}"]{--dim:1;--wire:var(--route);--weight:3;--tag:var(--amber);--numeral:var(--on-amber)}.explorer:has(#v-${view}:checked) [data-panel="${view}"]{display:flex}`).join("\n")}
</style>
<section class="explorer" aria-labelledby="map-title">
<h2 id="map-title">How it works</h2>
<p class="muted">Follow the numbers, or select a part to see what reaches it and what it sends on. The longer the bar on a part, the more lines changed there.</p>
<div class="map" style="height:${height}px">
${stages.map((stage) => `<div class="stage"><i class="lane" style="left:${percent(nodes.get(stage.components[0].id).x)};width:${percent(nodes.get(stage.components[0].id).width)}"></i><h3 style="left:${percent(nodes.get(stage.components[0].id).x)};width:${percent(nodes.get(stage.components[0].id).width)}">${text(stage.name)}</h3>${stage.components.map(node).join("\n")}</div>`).join("\n")}
<svg viewBox="0 0 ${WIDTH} ${height}" preserveAspectRatio="none" aria-hidden="true">${routes.map(({ points }, index) => `<polyline data-on="${stepViews(steps[index], index).join(" ")}" points="${points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ")}"/>`).join("")}</svg>
${routes.map(({ points, badge, arrow }, index) => `<span class="mark" data-on="${stepViews(steps[index], index).join(" ")}" aria-hidden="true"><i class="arrow ${arrow}" style="left:${percent(points.at(-1)[0])};top:${points.at(-1)[1].toFixed(1)}px"></i><b class="number" style="left:${percent(badge[0])};top:${badge[1].toFixed(1)}px">${index + 1}</b></span>`).join("\n")}
</div>
<div class="walk">
<ol class="steps">
<li><label class="step whole">${radio("all", true)}<b class="number">The whole map</b></label></li>
${steps.map((step, index) => `<li><label class="step" title="${text(step.carries).replace(/<[^>]+>/g, "")}">${radio(viewOf.step(index))}<b class="number">${index + 1}</b><span class="unseen">${text(step.carries)}</span></label></li>`).join("\n")}
</ol>
${next("all", viewOf.step(0), "Walk the steps")}
${steps.map((_, index) => (index + 1 < steps.length ? next(viewOf.step(index), viewOf.step(index + 1), "Next step") : next(viewOf.step(index), "all", "Back to the whole map"))).join("\n")}
</div>
<div class="detail" aria-live="polite">
<div class="panel" data-panel="all"><div><h3>The steps</h3><ol class="story">${steps.map((step, index) => stepLink(step, index, `${name(step.from)} → ${name(step.to)}`)).join("")}</ol></div><div><h3>What the map covers</h3>${overview}</div></div>
${steps.map(stepPanel).join("\n")}
${[...components.values()].map(componentPanel).join("\n")}
</div>
</section>`;
}
