(function (global) {
  'use strict';

  const MAX_HISTORY = 40;
  const TOOLS = ['select', 'line', 'rect', 'ellipse', 'arrow', 'freehand'];

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('标注底图无法读取'));
      img.src = src;
    });
  }

  function createAnnotation() {
    let stage = null;
    let shapeLayer = null;
    let trLayer = null;
    let transformer = null;
    let container = null;
    let width = 0;
    let height = 0;
    let enabled = false;
    let tool = 'select';
    let color = '#ff3b30';
    let strokeWidth = 4;
    let onChange = null;
    let drawing = null;
    let history = [];

    function notify() {
      if (typeof onChange === 'function') onChange();
    }

    function pushHistory() {
      if (!stage || !shapeLayer) return;
      history.push(shapeLayer.toJSON());
      if (history.length > MAX_HISTORY) history.shift();
    }

    function clearNodes() {
      if (!shapeLayer) return;
      shapeLayer.getChildren().forEach(node => node.destroy());
      shapeLayer.draw();
      selectNode(null);
    }

    function restore(json) {
      if (!stage || !shapeLayer) return;
      const parsed = typeof json === 'string' ? JSON.parse(json) : json;
      const rebuilt = Konva.Node.create(parsed);
      clearNodes();
      rebuilt.getChildren().slice().forEach(node => {
        node.moveTo(shapeLayer);
        node.draggable(tool === 'select');
      });
      rebuilt.destroy();
      shapeLayer.draw();
      notify();
    }

    function selectNode(node) {
      if (!transformer) return;
      transformer.nodes(node ? [node] : []);
      trLayer.draw();
    }

    function selectedNode() {
      return transformer && transformer.nodes().length ? transformer.nodes()[0] : null;
    }

    function applyStyle(shape) {
      shape.stroke(color);
      shape.strokeWidth(strokeWidth);
      shape.lineCap('round');
      shape.lineJoin('round');
      shape.draggable(false);
      shape.on('click tap', e => {
        if (!enabled) return;
        e.cancelBubble = true;
        if (tool === 'select') selectNode(shape);
      });
      shape.on('transformend dragend', () => {
        pushHistory();
        notify();
      });
      return shape;
    }

    function makeShape(point) {
      if (tool === 'rect') {
        return applyStyle(new Konva.Rect({ x: point.x, y: point.y, width: 0, height: 0 }));
      }
      if (tool === 'ellipse') {
        return applyStyle(new Konva.Ellipse({ x: point.x, y: point.y, radiusX: 0, radiusY: 0 }));
      }
      if (tool === 'arrow') {
        return applyStyle(new Konva.Arrow({
          points: [point.x, point.y, point.x, point.y],
          fill: color,
          pointerLength: Math.max(10, strokeWidth * 3),
          pointerWidth: Math.max(10, strokeWidth * 3)
        }));
      }
      if (tool === 'freehand') {
        return applyStyle(new Konva.Line({ points: [point.x, point.y], tension: 0.25 }));
      }
      return applyStyle(new Konva.Line({ points: [point.x, point.y, point.x, point.y] }));
    }

    function updateShape(shape, point) {
      const start = drawing.start;
      if (tool === 'rect') {
        shape.setAttrs({
          x: Math.min(start.x, point.x),
          y: Math.min(start.y, point.y),
          width: Math.abs(point.x - start.x),
          height: Math.abs(point.y - start.y)
        });
      } else if (tool === 'ellipse') {
        shape.setAttrs({
          x: (start.x + point.x) / 2,
          y: (start.y + point.y) / 2,
          radiusX: Math.abs(point.x - start.x) / 2,
          radiusY: Math.abs(point.y - start.y) / 2
        });
      } else if (tool === 'arrow' || tool === 'line') {
        shape.points([start.x, start.y, point.x, point.y]);
      } else if (tool === 'freehand') {
        const points = shape.points();
        const lastX = points[points.length - 2];
        const lastY = points[points.length - 1];
        if (Math.hypot(point.x - lastX, point.y - lastY) >= 2) {
          shape.points(points.concat([point.x, point.y]));
        }
      }
      shapeLayer.batchDraw();
    }

    function cancelDrawing() {
      if (!drawing) return;
      drawing.shape.destroy();
      drawing = null;
      shapeLayer.draw();
    }

    function finishDrawing() {
      if (!drawing) return;
      const shape = drawing.shape;
      const point = drawing.last;
      drawing = null;
      let valid = false;
      if (tool === 'rect') valid = shape.width() >= 3 && shape.height() >= 3;
      else if (tool === 'ellipse') valid = shape.radiusX() >= 2 && shape.radiusY() >= 2;
      else if (tool === 'freehand') valid = shape.points().length >= 4;
      else valid = Math.hypot(point.x - drawingStartX(shape), point.y - drawingStartY(shape)) >= 3;
      if (!valid) {
        shape.destroy();
        history.pop();
        shapeLayer.draw();
        return;
      }
      shape.draggable(true);
      shapeLayer.draw();
      notify();
    }

    function drawingStartX(shape) {
      return shape.points()[0];
    }

    function drawingStartY(shape) {
      return shape.points()[1];
    }

    function onPointerDown(e) {
      if (!enabled || !stage) return;
      const point = stage.getPointerPosition();
      if (!point) return;
      if (tool === 'select') {
        const target = e.target;
        selectNode(target && target.getParent() === shapeLayer ? target : null);
        return;
      }
      selectNode(null);
      pushHistory();
      const shape = makeShape(point);
      shapeLayer.add(shape);
      drawing = { shape, start: { x: point.x, y: point.y }, last: { x: point.x, y: point.y } };
      shapeLayer.draw();
    }

    function onPointerMove() {
      if (!enabled || !drawing || !stage) return;
      const point = stage.getPointerPosition();
      if (!point) return;
      drawing.last = { x: point.x, y: point.y };
      updateShape(drawing.shape, point);
    }

    function onPointerUp() {
      if (!enabled || !drawing) return;
      const point = stage && stage.getPointerPosition();
      if (point) {
        drawing.last = { x: point.x, y: point.y };
        updateShape(drawing.shape, point);
      }
      finishDrawing();
    }

    function mount(options) {
      const parent = options.stageEl;
      if (!parent) return;
      container = document.createElement('div');
      container.id = 'annotationStage';
      container.style.cssText = 'position:absolute;left:0;top:0;transform-origin:0 0;pointer-events:none;display:none;z-index:6;';
      parent.appendChild(container);
      width = Math.max(1, Number(options.width) || 1);
      height = Math.max(1, Number(options.height) || 1);
      onChange = options.onChange || null;
      stage = new Konva.Stage({ container, width, height });
      shapeLayer = new Konva.Layer();
      trLayer = new Konva.Layer();
      transformer = new Konva.Transformer({
        rotateEnabled: false,
        keepRatio: false,
        borderStroke: '#3976d8',
        anchorFill: '#ffffff',
        anchorStroke: '#3976d8',
        anchorSize: 9
      });
      stage.add(shapeLayer);
      stage.add(trLayer);
      trLayer.add(transformer);
      stage.on('pointerdown', onPointerDown);
      stage.on('pointermove', onPointerMove);
      stage.on('pointerup', onPointerUp);
      global.addEventListener('pointerup', onPointerUp);
      syncView(options.scale || 1);
    }

    function syncView(scale) {
      if (!container || !stage) return;
      const s = Number(scale) > 0 ? Number(scale) : 1;
      container.style.transform = 'scale(' + s + ')';
    }

    function setSize(nextWidth, nextHeight, scale) {
      width = Math.max(1, Number(nextWidth) || 1);
      height = Math.max(1, Number(nextHeight) || 1);
      if (stage) stage.size({ width, height });
      if (scale != null) syncView(scale);
    }

    function setEnabled(value) {
      enabled = !!value;
      if (!container) return;
      selectNode(null);
      cancelDrawing();
      container.style.pointerEvents = enabled ? 'auto' : 'none';
      container.style.display = enabled ? 'block' : 'none';
      setTool(tool);
    }

    function setTool(nextTool) {
      tool = TOOLS.includes(nextTool) ? nextTool : 'select';
      if (!shapeLayer) return;
      if (tool !== 'select') cancelDrawing();
      selectNode(null);
      shapeLayer.getChildren().forEach(shape => shape.draggable(enabled && tool === 'select'));
      shapeLayer.draw();
    }

    function setStyle(style) {
      if (style && typeof style.color === 'string') color = style.color;
      if (style && Number(style.strokeWidth) > 0) strokeWidth = Number(style.strokeWidth);
      const node = selectedNode();
      if (node && tool === 'select') {
        node.stroke(color);
        node.strokeWidth(strokeWidth);
        if (node.className === 'Arrow') node.fill(color);
        pushHistory();
        shapeLayer.draw();
        notify();
      }
    }

    function undo() {
      if (!history.length) return false;
      restore(history.pop());
      return true;
    }

    function clear() {
      if (!hasContent()) return;
      pushHistory();
      clearNodes();
      notify();
    }

    function deleteSelected() {
      const node = selectedNode();
      if (!node) return false;
      pushHistory();
      selectNode(null);
      node.destroy();
      shapeLayer.draw();
      notify();
      return true;
    }

    function count() {
      return shapeLayer ? shapeLayer.getChildren().length : 0;
    }

    function hasContent() {
      return count() > 0;
    }

    function serialize() {
      return shapeLayer ? { width, height, json: shapeLayer.toJSON() } : null;
    }

    function load(data) {
      if (!stage || !shapeLayer) return;
      const notifyFn = onChange;
      onChange = null;
      try {
        if (!data) { history = []; clearNodes(); return; }
        let payload = data;
        if (typeof data === 'string') {
          try { payload = JSON.parse(data); } catch (e) { history = []; clearNodes(); return; }
        }
        const json = payload && payload.json ? payload.json : payload;
        if (!json) { history = []; clearNodes(); return; }
        history = [];
        try { restore(json); } catch (e) { history = []; clearNodes(); }
      } finally {
        onChange = notifyFn;
      }
    }

    function toTransparentPng() {
      if (!shapeLayer || !hasContent()) return null;
      return shapeLayer.toDataURL({ pixelRatio: 1, x: 0, y: 0, width, height });
    }

    async function toCompositePng(base) {
      if (!shapeLayer) return null;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (base) {
        const image = typeof base === 'string' ? await loadImage(base) : base;
        ctx.drawImage(image, 0, 0, width, height);
      }
      ctx.drawImage(shapeLayer.toCanvas(), 0, 0, width, height);
      return canvas.toDataURL('image/png');
    }

    return {
      mount, syncView, setSize, setEnabled, setTool, setStyle,
      undo, clear, deleteSelected, count, hasContent, serialize, load,
      toTransparentPng, toCompositePng,
      get enabled() { return enabled; },
      get tool() { return tool; },
      get color() { return color; },
      get strokeWidth() { return strokeWidth; }
    };
  }

  global.AIPhotoAnnotation = createAnnotation();
})(window);
