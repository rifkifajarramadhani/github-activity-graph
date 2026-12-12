import assert from "node:assert/strict";
import { test } from "bun:test";
import { renderGraph } from "../src/render.ts";
import { themes } from "../src/themes.ts";

for (const count of [7, 31, 365]) {
  test(`draw-on stroke reaches the final marker over ${count} days`, () => {
    const days = Array.from({ length: count }, (_, i) => ({
      date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
      contributionCount: i === count - 1 ? 3 : i === count - 2 ? 11 : (i % 7) * 3,
    }));
    const svg = renderGraph({
      username: "example",
      contributions: { days, total: days.reduce((sum, day) => sum + day.contributionCount, 0) },
      theme: themes.dark,
      hideBorder: true,
      days: count,
    });

    const path = svg.match(/class="ag-line" d="([^"]+)"/)[1];
    const [move, ...curves] = path.split(" C ");
    assert.equal(curves.length, count - 1);
    let [x, y] = move.slice(2).split(" ").map(Number);
    // Even a straight line between each pair of samples must fit inside the dash.
    let minimumLength = 0;
    for (const curve of curves) {
      const [nextX, nextY] = curve.split(", ").at(-1).split(" ").map(Number);
      minimumLength += Math.hypot(nextX - x, nextY - y);
      [x, y] = [nextX, nextY];
    }
    assert.ok(svg.split('<g class="ag-hit">')[0].includes(`<circle cx="${x}" cy="${y}" r="3"`));
    const dash = Number(svg.match(/stroke-dasharray: (\d+)/)[1]);
    assert.ok(dash >= minimumLength, `dash ${dash} falls short of ${minimumLength}`);
  });
}
