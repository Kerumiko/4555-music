const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'public/css/theme.css'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'public/js/player.js'), 'utf8');

test('overlay caption scrolls instead of clipping a long title', () => {
  assert.match(css, /body\.page-player #caption \{[^}]*white-space: nowrap;/, 'caption must stay on one line');
  assert.match(css, /body\.page-player #caption \{[^}]*overflow: hidden;/, 'overflow must be hidden inside the frame');
  assert.match(css, /body\.page-player #caption \.cap-inner \{[^}]*display: inline-block;/, 'caption needs an inner block to translate');
  assert.match(css, /body\.page-player #caption\.marquee \.cap-inner \{[^}]*animation: cap-scroll/, 'long text must be animated');
  assert.match(css, /@keyframes cap-scroll \{[\s\S]*?translateX\(calc\(-1 \* var\(--cap-shift, 0px\)\)\)/, 'scroll distance must come from measured overflow');
  assert.match(js, /const shift = Math\.round\(inner\.scrollWidth - \(cap\.clientWidth - pad\)\);/, 'overflow must be measured without padding');
  assert.match(js, /inner\.style\.setProperty\('--cap-shift', shift \+ 'px'\);/, 'measured overflow must drive the animation');
  assert.match(js, /cap\.classList\.add\('marquee'\);/, 'marquee only for text that does not fit');
  assert.match(js, /if \(shift < 8\) return;/, 'short titles must stay centered');
});

test('caption is slightly larger and accented but restrained', () => {
  const block = css.match(/body\.page-player #caption \{([^}]*)\}/);
  assert.ok(block, 'caption rule must exist');
  const size = Number((block[1].match(/font-size:\s*(\d+)px/) || [])[1]);
  assert.ok(size >= 19 && size <= 22, `caption font must be slightly larger, got ${size}`);
  assert.match(css, /body\.page-player #caption b \{[\s\S]*?linear-gradient/, 'requester accent must use a gradient');
  assert.match(css, /@keyframes cap-hue/, 'accent must animate');
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]{0,200}animation: none/, 'animation must respect reduced motion');
});

test('caption updates only when the track changes and clears on stop', () => {
  assert.match(js, /if \(!cap\.clientWidth\) return;/, 'hidden caption must not be measured');
  assert.match(js, /new ResizeObserver\(/, 'caption must re-measure when the frame appears');
  assert.match(js, /if \(key && cap\.dataset\.key === key && cap\.firstElementChild\) return;/, 'same track must not restart the scroll');
  assert.match(js, /cap\.removeAttribute\('data-key'\);\s*cap\.textContent = '';/, 'stop must clear the caption');
  assert.match(js, /addEventListener\('resize', \(\) => \{[\s\S]{0,160}fitCaption/, 'resize must re-measure the caption');
});
