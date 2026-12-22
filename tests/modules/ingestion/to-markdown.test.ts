import { describe, expect, test } from "bun:test";
import { htmlToMarkdown, pdfTextLayer } from "@modules/ingestion";

const page = (body: string) =>
  `<!doctype html><html><head><title>Titolo della scheda</title><style>p{}</style></head><body>${body}</body></html>`;

const SITE = page(`
  <a href="#main" class="skip">Vai al contenuto</a>
  <header><a href="/">Trattoria</a><nav><a href="/menu">Il menù</a><a href="/chef">Lo chef</a></nav></header>
  <div id="cookie-banner">Usiamo i cookie <button>Accetta</button></div>
  <main id="main">
    <h1>Il menù</h1>
    <section>
      <header><h2>Antipasti</h2></header>
      <p>Bruschetta <strong>5,00 €</strong></p>
      <img src="foto.jpg" alt="Una bruschetta">
      <p>Prenota su <a href="https://example.com/prenota">questo link</a></p>
    </section>
    <table><tr><th>Vino</th><th>Prezzo</th></tr><tr><td>Montepulciano</td><td>18 €</td></tr></table>
    <div hidden>Testo nascosto</div>
    <a href="#top">Torna su</a>
  </main>
  <footer>Via Roma 1 · Tel. 0871 000000</footer>
`);

describe("htmlToMarkdown", () => {
  const markdown = htmlToMarkdown(SITE, { isHomepage: false });

  test("tiene il contenuto con i titoli delle sezioni", () => {
    expect(markdown).toContain("# Il menù");
    expect(markdown).toContain("## Antipasti"); // header dentro una section: è contenuto
    expect(markdown).toContain("Bruschetta **5,00 €**");
  });

  test("toglie navigazione, header della pagina, cookie, testo nascosto e head", () => {
    for (const noise of [
      "Lo chef",
      "Usiamo i cookie",
      "Accetta",
      "Testo nascosto",
      "Titolo della scheda",
    ]) {
      expect(markdown).not.toContain(noise);
    }
  });

  test("toglie immagini e link interni; gli altri link diventano testo", () => {
    expect(markdown).not.toContain("![");
    expect(markdown).not.toContain("Vai al contenuto");
    expect(markdown).not.toContain("Torna su");
    expect(markdown).toContain("Prenota su questo link");
    expect(markdown).not.toContain("example.com");
  });

  test("i piatti scritti dentro un link vuoto restano; le voci senza testo no", () => {
    const menu = htmlToMarkdown(
      page(`<main><h2>Antipasti</h2><ul>
        <li><a href="#"><div><span>Carpaccio</span> <span>15,00€</span></div><p>Senza glutine</p></a></li>
        <li><a href="#"><img src="x.jpg"></a></li>
        <li>Chili 9,00€</li></ul>
        <a href="#top">↑ Torna all'inizio</a><a href="#main">Skip to content</a></main>`),
      { isHomepage: false },
    );
    expect(menu).toContain("Carpaccio 15,00€");
    expect(menu).toContain("Senza glutine");
    expect(menu).toContain("Chili 9,00€");
    expect(menu).not.toMatch(/^\s*-\s*$/m);
    expect(menu).not.toMatch(/Torna|Skip/);
  });

  test("le tabelle restano tabelle", () => {
    expect(markdown).toContain("| Vino | Prezzo |");
    expect(markdown).toContain("| Montepulciano | 18 € |");
  });

  test("il footer della pagina resta solo nella homepage", () => {
    expect(markdown).not.toContain("0871 000000");
    expect(htmlToMarkdown(SITE, { isHomepage: true })).toContain("Via Roma 1 · Tel. 0871 000000");
  });

  test("una pagina senza testo dà una stringa vuota", () => {
    expect(
      htmlToMarkdown(page("<nav><a href='/'>Home</a></nav><img src='x.jpg'>"), {
        isHomepage: false,
      }),
    ).toBe("");
  });
});

/** Un PDF minimo con una riga di testo, con la tabella xref corretta. */
function tinyPdf(text: string): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 12 Tf 10 50 Td (${text}) Tj ET`;
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

describe("pdfTextLayer", () => {
  test("estrae il testo di un PDF", async () => {
    expect(await pdfTextLayer(tinyPdf("Menu del giorno: carbonara 12 euro"))).toBe(
      "Menu del giorno: carbonara 12 euro",
    );
  });
});
