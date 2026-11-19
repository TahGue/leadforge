/** Unit tests for reading a company website safely (no database, no network). */
import { describe, expect, it } from "vitest";
import { checkUrl, infoLinks, isBlockedAddress, parseQuestions, readHtml, readWebsite, UnsafeUrlError, websiteUrl, type FetchedPage } from "./website";

describe("checkUrl", () => {
  it.each([
    ["ftp://example.com/", "only http and https"],
    ["https://user:pw@example.com/", "credentials"],
    ["https://example.com:8080/", "standard web ports"],
    ["http://localhost/", "local hosts"],
    ["http://intranet.local/", "local hosts"],
    ["http://metadata.google.internal/", "local hosts"],
    ["http://127.0.0.1/", "not public"],
    ["http://10.1.2.3/", "not public"],
    ["http://169.254.169.254/latest/meta-data", "not public"],
    ["http://[::1]/", "not public"],
    ["http://[::ffff:127.0.0.1]/", "not public"],
    ["http://intranet/", "public domain name"],
  ])("rejects %s", (url, reason) => {
    expect(() => checkUrl(url)).toThrow(UnsafeUrlError);
    expect(() => checkUrl(url)).toThrow(reason);
  });

  it("accepts public http(s) URLs", () => {
    expect(checkUrl("https://www.oliorossi.it/chi-siamo").hostname).toBe("www.oliorossi.it");
    expect(checkUrl("http://93.184.215.14/").hostname).toBe("93.184.215.14");
  });

  it("blocks private, loopback, link-local and mapped addresses but not public ones", () => {
    for (const address of ["10.0.0.1", "172.16.5.5", "192.168.1.1", "100.64.0.1", "0.0.0.0", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "not-an-ip"]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    for (const address of ["8.8.8.8", "93.184.215.14", "2a00:1450:4001::200e"]) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });

  it("adds https to a bare domain", () => {
    expect(websiteUrl(" example.se/sv ")).toBe("https://example.se/sv");
    expect(websiteUrl("http://example.se")).toBe("http://example.se");
  });
});

const HOME = `<!doctype html><html lang="it"><head><title>Oleificio Rossi &amp; Figli | Frantoio</title>
<meta name="description" content="Macchine per frantoi oleari dal 1960"><script>var hidden = "do not read";</script><style>.x{}</style></head>
<body><nav><a href="/chi-siamo">Chi siamo</a> <a href="/prodotti/">Prodotti</a> <a href="/contatti">Contatti</a>
<a href="https://other.example/about">Partner</a> <a href="/catalogo.pdf">Catalogo PDF</a> <a href="mailto:info@rossi.it">Mail</a></nav>
<h1>Frantoi e decanter</h1><p>Costruiamo decanter e gramole per oleifici.</p><!-- note --></body></html>`;

describe("readHtml", () => {
  it("returns visible text, title, description, language and links", () => {
    const page = readHtml(HOME, "https://www.rossi.it/");
    expect(page.title).toBe("Oleificio Rossi & Figli | Frantoio");
    expect(page.description).toBe("Macchine per frantoi oleari dal 1960");
    expect(page.language).toBe("it");
    expect(page.text).toContain("Costruiamo decanter e gramole per oleifici.");
    expect(page.text).not.toContain("do not read");
    expect(page.text).not.toContain("note");
    expect(page.links.map((l) => l.href)).toContain("https://www.rossi.it/chi-siamo");
    expect(page.links.some((l) => l.href.startsWith("mailto:"))).toBe(false);
  });

  it("picks same-site about and product pages, skipping files and other sites", () => {
    const page = readHtml(HOME, "https://www.rossi.it/");
    expect(infoLinks(page, "https://www.rossi.it/")).toEqual(["https://www.rossi.it/chi-siamo", "https://www.rossi.it/prodotti/"]);
  });
});

describe("readWebsite", () => {
  it("reads the front page and its info pages, and survives a broken subpage", async () => {
    const pages: Record<string, FetchedPage> = {
      "https://rossi-test.it/": { url: "https://www.rossi-test.it/", status: 200, contentType: "text/html", body: HOME.replace("www.rossi.it", "www.rossi-test.it") },
      "https://www.rossi-test.it/chi-siamo": { url: "https://www.rossi-test.it/chi-siamo", status: 200, contentType: "text/html", body: "<p>Dal 1960 serviamo i frantoi di tutta Italia e Spagna.</p>" },
    };
    const requested: string[] = [];
    const reading = await readWebsite("rossi-test.it", async (url) => {
      requested.push(url);
      const page = pages[url];
      if (!page) throw new Error("connection reset");
      return page;
    });
    expect(requested).toEqual(["https://rossi-test.it/", "https://www.rossi-test.it/chi-siamo", "https://www.rossi-test.it/prodotti/"]);
    expect(reading.pages).toEqual(["https://www.rossi-test.it/", "https://www.rossi-test.it/chi-siamo"]);
    expect(reading.text).toContain("Description: Macchine per frantoi oleari dal 1960");
    expect(reading.text).toContain("serviamo i frantoi di tutta Italia");
  });
});

describe("parseQuestions", () => {
  it("keeps up to three well-formed, unanswered questions", () => {
    const questions = parseQuestions(
      [
        { id: "Buyer Type", question: "Who buys from you?", options: ["Oil mills", "Farms", "Oil mills"], multiple: true },
        { id: "x", question: "Which markets?", options: ["Italy"] },
        { id: "markets", question: "Already answered?", options: ["Yes", "No"] },
        { question: "Include <script>?", options: ["a", "b"] },
        { id: "size", question: "Which company size?", options: ["Small", "Medium", "Large"] },
        { id: "more", question: "Widen to bottlers?", options: ["Yes", "No"] },
        { id: "extra", question: "A fourth question?", options: ["Yes", "No"] },
      ],
      [{ question: "already answered?", answer: "yes" }],
    );
    expect(questions).toEqual([
      { id: "buyer_type", question: "Who buys from you?", options: ["Oil mills", "Farms"], multiple: true },
      { id: "size", question: "Which company size?", options: ["Small", "Medium", "Large"], multiple: false },
      { id: "more", question: "Widen to bottlers?", options: ["Yes", "No"], multiple: false },
    ]);
  });
});
