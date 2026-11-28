// Turning pasted text into paragraphs.
//
// A web page carries its own structure and a PDF carries geometry to infer it from. Pasted text
// carries neither: what arrives from a terminal, a chat transcript, a log or an email is a block
// of lines, hard-wrapped at some column, framed in box-drawing characters, and prefixed with
// gutter glyphs that mean something to the eye and nothing to a voice.
//
// Read literally, that is unlistenable: every wrapped line becomes its own sentence and every
// border is read as punctuation. So the structure is inferred from the lines themselves. Blank
// lines, decoration-only lines, a change of indent and a line that stops well short of the wrap
// column all end a paragraph; anything else continues the one before it.
//
// Pure text in, { kind, text } blocks out — no DOM — so it can be tested, and so pasted text
// goes on to become exactly the document model a web page or a PDF produces.
(() => {
  const VX = (globalThis.VX ||= {});
  if (VX.plain) return;

  const { clean } = VX.model;

  // Escape sequences survive a paste from a log file or a `script` capture, and nothing
  // downstream can speak them. CSI and OSC sequences, then bare two-character escapes.
  const ANSI = /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

  // Vertical box borders, with any horizontal rule left over from a corner. A framed terminal
  // panel — "│ > ask me something │" — is the text inside it, not the box around it.
  const LEFT = /^[\s\u2500-\u257f]*[\u2502\u2503\u2506\u2507\u250a\u250b\u2551|]\s?/;
  const RIGHT = /\s?[\u2502\u2503\u2506\u2507\u250a\u250b\u2551|][\s\u2500-\u257f]*$/;

  // A bullet the way markdown writes one — kept, because it marks a list item. Any other leading
  // glyph is gutter: a spinner, a status tick, a shell prompt, a tree elbow.
  const BULLET = /^(?:[-*+•‣⁃∙◦]|\d{1,3}[.)])\s+/;
  const GUTTER = /^(?:[^\p{L}\p{N}\s]\ufe0f?[\t ]+)+/u;

  // A line with nothing in it to say: a rule, a row of box corners, a lone pipe, "...". It still
  // means something — it separates what is above from what is below — so it ends a paragraph
  // rather than being quietly skipped.
  const isRule = (t) => t !== '' && !/[\p{L}\p{N}]/u.test(t);

  const unframe = (line) => line.replace(LEFT, '').replace(RIGHT, '');

  /**
   * One line, read for what it is. An empty `text` means the line only separates paragraphs.
   *
   * `indent` is the column the spoken text starts at, past the whitespace and any marker — not
   * the whitespace alone. A CLI puts its glyph in the gutter and indents the wrapped rest of the
   * line underneath the text ("\u23fa I said" then "  something long"), so only a column measured
   * past the glyph tells a continuation from a new, genuinely indented thought.
   */
  function lineOf(line) {
    const bare = unframe(line);
    const ws = bare.match(/^[\t ]*/)[0].replace(/\t/g, '    ').length;
    const t = bare.trim();
    const say = (kind, text, marker = 0) =>
      ({ kind, text: isRule(text) ? '' : clean(text), indent: ws + marker, raw: t });

    if (/^(?:```|~~~)/.test(t)) return { fence: true, kind: 'text', text: '', indent: ws, raw: t };
    const heading = t.match(/^#{1,6}\s+(.*)$/);
    if (heading) return say('heading', heading[1], t.length - heading[1].length);
    const quote = t.match(/^>+\s*(.*)$/);
    if (quote) return say('quote', quote[1], t.length - quote[1].length);
    const bullet = t.match(BULLET);
    if (bullet) return say('item', t.slice(bullet[0].length), bullet[0].length);
    const gutter = t.match(GUTTER);
    return gutter ? say('text', t.slice(gutter[0].length), gutter[0].length) : say('text', t);
  }

  /**
   * How wide the text was wrapped, guessed from the longest body line. Hard-wrapped prose runs
   * close to that column on every line but a paragraph's last, which is what makes a short line a
   * paragraph end. Text that is all short lines — a list of paths, a column of names — falls
   * short of it everywhere, so every line stands alone, which is also right.
   *
   * Guessing wrong is cheap in both directions: a missed break loses a pause between paragraphs
   * and an extra break adds one. Neither drops a word.
   */
  const wrapOf = (lines) =>
    Math.max(1, ...lines.filter((l) => !l.fence && l.kind !== 'heading' && l.text).map((l) => l.text.length));

  const SHORT = 0.75;

  /**
   * @param raw the pasted text
   * @returns [{ kind, text }] ready for VX.model.buildModel
   */
  function blocksFromText(raw) {
    const lines = String(raw || '').replace(ANSI, '').replace(/\r\n?/g, '\n').split('\n').map(lineOf);
    const wrap = wrapOf(lines);
    const blocks = [];
    let para = null;
    let fenced = false;
    const flush = () => { if (para && para.text) blocks.push({ kind: para.kind, text: para.text }); para = null; };
    const start = (l) => { para = { kind: l.kind, text: l.text, indent: l.indent, short: l.text.length < wrap * SHORT }; };

    for (const l of lines) {
      // A fence is a boundary whichever way it faces. Inside one every line is read as written:
      // there, the line breaks and the indentation are the meaning, and joining wrapped lines
      // into paragraphs would destroy it.
      if (l.fence) { flush(); fenced = !fenced; continue; }
      if (fenced) { flush(); if (l.raw && !isRule(l.raw)) blocks.push({ kind: 'code', text: l.raw }); continue; }
      if (!l.text) { flush(); continue; }
      // Only a plain line continues anything, and only where the text keeps the same column and
      // the line before it ran to the wrap. A bullet or a quote that wraps is still that bullet,
      // which is why the kind here is the paragraph's and not this line's.
      const continues = para && l.kind === 'text' && para.kind !== 'heading'
        && !para.short && Math.abs(l.indent - para.indent) <= 1;
      if (!continues) { flush(); start(l); continue; }
      para.text = clean(para.text + ' ' + l.text);
      para.short = l.text.length < wrap * SHORT;
    }
    flush();
    return blocks;
  }

  VX.plain = { blocksFromText, lineOf, unframe, isRule, wrapOf };
})();
