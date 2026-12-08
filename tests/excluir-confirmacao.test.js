// Teste de ponta a ponta da exclusão em dois toques.
// Uso: node tests/excluir-confirmacao.test.js  (precisa do pacote "playwright" instalado)
const path = require("path");
const assert = require("assert");
const { chromium } = require("playwright");

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("file://" + path.resolve(__dirname, "..", "index.html"));
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  // Cria um lançamento
  await page.fill("#desc", "Mercado teste");
  await page.fill("#valor", "42");
  await page.click("#add");
  const btn = page.locator("#lista li button", { hasText: "Excluir" }).first();
  await btn.waitFor();

  // Primeiro toque: não exclui, só pede confirmação
  await btn.click();
  assert.strictEqual(await page.locator("#lista li").count(), 1, "não deve excluir no primeiro toque");
  const btn2 = page.locator("#lista li button.perigo").first();
  assert.strictEqual(await btn2.textContent(), "Confirmar");

  // Segundo toque: exclui
  await btn2.click();
  assert.strictEqual(await page.locator("#lista li.empty").count(), 1, "deve excluir no segundo toque");

  // Expiração: primeiro toque, espera 3,2s e o botão volta ao normal
  await page.fill("#desc", "Outro teste");
  await page.fill("#valor", "10");
  await page.click("#add");
  await page.locator("#lista li button", { hasText: "Excluir" }).first().click();
  await page.waitForTimeout(3200);
  assert.strictEqual(await page.locator("#lista li button.perigo").count(), 0, "confirmação deve expirar");
  assert.strictEqual(await page.locator("#lista li").count(), 1, "item não deve ter sido excluído");

  assert.deepStrictEqual(errors, [], "não deve haver erros de página");
  await browser.close();
  console.log("OK: exclusão em dois toques");
})().catch((e) => {
  console.error("FALHOU:", e.message);
  process.exit(1);
});
