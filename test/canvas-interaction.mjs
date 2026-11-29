import assert from 'node:assert/strict';

export async function verifyCanvasInteraction({ command, evaluate, wait }) {
  const viewport = '#viewport';
  const selection = 'window.getSelection().rangeCount';
  const camera = 'document.querySelector("#stage").style.transform';
  const currentCard = 'document.querySelector(".map-card.selected")?.dataset.key';
  const send = (type, point) => command('Input.dispatchMouseEvent', {
    type, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...point
  });
  const press = (type, key, windowsVirtualKeyCode, modifiers = 0) =>
    command('Input.dispatchKeyEvent', {
      type, key, code: key === 'Enter' ? 'Enter' : 'KeyA', windowsVirtualKeyCode, modifiers,
      ...(type === 'keyDown' && key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {})
    });
  const pointAt = (selector) => evaluate(`(() => {
    const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  const selected = await evaluate(currentCard);
  const startCamera = await evaluate(camera);
  const response = await evaluate(`(() => {
    const text = document.querySelector('#response-text').firstChild;
    const character = (offset) => {
      const r = new Range();
      r.setStart(text, offset);
      r.setEnd(text, offset + 1);
      const rect = r.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    };
    return { start: character(0), end: character(8) };
  })()`);
  const blank = await evaluate(`(() => {
    const canvas = document.querySelector('${viewport}');
    const { x, y } = canvas.getBoundingClientRect();
    const point = { x: x + 20, y: y + 20 };
    if (document.elementFromPoint(point.x, point.y) !== canvas) throw new Error('预期画布空白位置');
    return point;
  })()`);

  await send('mousePressed', response.start);
  await send('mouseMoved', response.end);
  await send('mouseReleased', response.end);
  await wait('window.getSelection().toString().length >= 4');

  await send('mousePressed', blank);
  assert.equal(await evaluate(selection), 0, '按下画布即清除已有 DOM 选区');
  await send('mouseMoved', response.end);
  await wait('document.querySelector("#viewport").classList.contains("dragging")');
  assert.equal(await evaluate(selection), 0, '拖出画布并经过回复文字时仍由画布捕获');
  await send('mouseReleased', response.end);
  assert.equal(await evaluate(selection), 0, '松开后也不可留有折叠的 DOM Range');
  await wait(camera + ' !== ' + JSON.stringify(startCamera));
  assert.equal(await evaluate('document.querySelector("#viewport").classList.contains("dragging")'), false);

  const panned = await evaluate(camera);
  await send('mousePressed', response.start);
  await send('mouseMoved', blank);
  await send('mouseReleased', blank);
  assert.equal(await evaluate(camera), panned, '从会话内开始的手势不能平移画布');
  const staysInReply = '(() => { const s = window.getSelection(), pane = document.querySelector("#response-text");' +
    'return !s.rangeCount || (pane.contains(s.anchorNode) && pane.contains(s.focusNode)); })()';
  await wait(staysInReply);

  await evaluate('window.getSelection().selectAllChildren(document.querySelector("#viewport"))');
  await wait(selection + ' === 0');
  assert.equal(await evaluate('document.querySelector("#response-text").dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true }))'), false);
  assert.equal(await evaluate('document.querySelector("#viewport").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))'), false);
  assert.equal(await evaluate('document.querySelector("#viewport").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true }))'), false);
  await evaluate('document.querySelector("#viewport").focus()');
  await press('keyDown', 'a', 65, 2);
  await press('keyUp', 'a', 65, 2);
  assert.equal(await evaluate(selection), 0, '地图取得焦点后 Ctrl+A 不能选到页面文字');
  const zoomLevel = 'document.querySelector("#zoom-value").value';
  const beforeZoom = await evaluate(zoomLevel);
  await command('Input.dispatchMouseEvent', { type: 'mouseWheel', ...blank, deltaX: 0, deltaY: 110, modifiers: 2 });
  await wait(zoomLevel + ' !== ' + JSON.stringify(beforeZoom));
  assert.equal(await evaluate(selection), 0);

  await evaluate('document.querySelector("#center-graph").click()');
  await wait('document.querySelectorAll(".map-card").length === 7');
  assert.equal(await evaluate(currentCard), selected);
  assert.equal(await evaluate('document.querySelector(".map-card").textContent'), '', '卡片标签没有 DOM 文字节点');
  assert.ok(await evaluate('document.querySelector(".map-card").getAttribute("aria-label")'));
  const titleSelector = '[data-key="demo-main:s3"] .card-title';
  const cardTitle = await pointAt(titleSelector);
  await send('mousePressed', cardTitle);
  await send('mouseReleased', cardTitle);
  await wait(currentCard + ' === "demo-main:s3"');
  const cardCamera = await evaluate(camera);
  await send('mousePressed', cardTitle);
  const moved = { x: cardTitle.x + 42, y: cardTitle.y + 20 };
  await send('mouseMoved', moved);
  await send('mouseReleased', moved);
  await wait(camera + ' !== ' + JSON.stringify(cardCamera));
  assert.equal(await evaluate(selection), 0);
  await evaluate('document.querySelector(' + JSON.stringify('[data-key="' + selected + '"]') + ').focus()');
  assert.equal(await evaluate('document.activeElement.dataset.key'), selected);
  await press('keyDown', 'Enter', 13);
  await press('keyUp', 'Enter', 13);
  await wait(currentCard + ' === ' + JSON.stringify(selected));
  await evaluate('document.querySelector("#center-graph").click()');

  await evaluate('document.querySelector("#new-chat").click()');
  await wait('document.querySelector("#dialog").open');
  await evaluate('document.querySelector("#dialog textarea").focus()');
  await command('Input.insertText', { text: '首条消息' });
  await press('keyDown', 'a', 65, 2);
  await press('keyUp', 'a', 65, 2);
  await wait('(() => { const field = document.querySelector("#dialog textarea"); return field.selectionStart === 0 && field.selectionEnd === field.value.length; })()');
  await command('Input.insertText', { text: '替换后的消息' });
  assert.equal(await evaluate('document.querySelector("#dialog textarea").value'), '替换后的消息');
  await evaluate('document.querySelector("#cancel-modal").click()');
}
