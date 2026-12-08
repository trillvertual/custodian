import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";

async function audit(page: Page, surface: string) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((done) => {
      requestAnimationFrame(() => requestAnimationFrame(() => done()));
    });
    await Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.effect?.getComputedTiming().iterations !== Infinity,
        )
        .map((animation) => animation.finished.catch(() => {})),
    );
  });
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"])
    .analyze();
  expect(
    result.violations.map(({ id, impact, nodes }) => ({
      id,
      impact,
      targets: nodes.map((n) => n.target),
    })),
    surface,
  ).toEqual([]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    `${surface}: document overflow`,
  ).toBe(true);
  await expect(
    page.locator('datalist, [title], select:not([aria-hidden="true"])'),
  ).toHaveCount(0);
}

async function navigate(page: Page, title: string, mobile: boolean) {
  if (mobile) {
    await page.getByRole("button", { name: "Открыть навигацию" }).click();
  }
  await page
    .locator(".sidebar")
    .getByRole("button", {
      name: title === "Все записи" ? /^Все записи(?:\s|$)/ : title,
      exact: true,
    })
    .click();
}

test("API & MCP token lifecycle and infra-billing sync/push workflow pass WCAG on desktop and mobile", async ({
  page,
  context,
}, info) => {
  test.setTimeout(120000);
  const mobile = info.project.name === "mcp-mobile";
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);

  let accountSyncError: string | null = "Token expired (401)";
  const patchedPayloads: Record<string, unknown>[] = [];

  const mockBilling: Server = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer SYNTHETIC-BROWSER-BILLING-KEY") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unauthorized" } }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = chunks.length
        ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >)
        : {};
      res.setHeader("content-type", "application/json");
      const url = req.url ?? "/";

      if (req.method === "GET" && url === "/api/providers") {
        res.end(
          JSON.stringify([
            {
              uuid: "00000000-0000-0000-0000-000000000501",
              name: "Timeweb Cloud",
              kind: "timeweb",
              loginUrl: "https://timeweb.cloud",
              servicesCount: 1,
              balances: [{ amount: "850.00", currency: "RUB" }],
              accounts: [
                {
                  uuid: "00000000-0000-0000-0000-000000000601",
                  providerUuid: "00000000-0000-0000-0000-000000000501",
                  label: "Prod RU",
                  isEnabled: true,
                  isPostpaid: false,
                  balance: "850.00",
                  balanceCurrency: "RUB",
                  lastSyncAt: "2026-12-08T12:00:00.000Z",
                  lastSyncError: accountSyncError,
                  servicesCount: 1,
                },
              ],
            },
          ]),
        );
        return;
      }

      if (req.method === "GET" && url === "/api/services") {
        res.end(
          JSON.stringify([
            {
              uuid: "00000000-0000-0000-0000-000000000701",
              providerUuid: "00000000-0000-0000-0000-000000000501",
              accountUuid: "00000000-0000-0000-0000-000000000601",
              name: "msk-edge-01",
              description: "Edge relay",
              type: "vps",
              externalId: "tw-101",
              meta: { ip: "198.51.100.25" },
              countryCode: "RU",
              cost: "490.00",
              currency: "RUB",
              period: "monthly",
              nextBillingAt: "2026-12-25T00:00:00.000Z",
              isActive: true,
              isManaged: true,
            },
          ]),
        );
        return;
      }

      if (req.method === "GET" && url === "/api/analytics/summary") {
        res.end(
          JSON.stringify({
            baseCurrency: "RUB",
            monthlyTotal: "490.00",
            yearlyProjection: "5880.00",
            upcomingBillings: [],
            overdueBillings: [],
            balanceRunway: [
              {
                accountUuid: "00000000-0000-0000-0000-000000000601",
                daysLeft: 51,
                hoursLeft: 1224,
                severity: "ok",
              },
            ],
            balanceTopUps: [],
          }),
        );
        return;
      }

      if (
        req.method === "PATCH" &&
        url === "/api/provider-accounts/00000000-0000-0000-0000-000000000601"
      ) {
        patchedPayloads.push(body);
        accountSyncError = null;
        res.end(
          JSON.stringify({
            uuid: "00000000-0000-0000-0000-000000000601",
            providerUuid: "00000000-0000-0000-0000-000000000501",
            label: "Prod RU",
          }),
        );
        return;
      }

      if (
        req.method === "POST" &&
        url ===
          "/api/provider-accounts/00000000-0000-0000-0000-000000000601/sync"
      ) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });

  await new Promise<void>((resolve) => {
    mockBilling.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = mockBilling.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Mock server failed to bind");
  }
  const mockBillingUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await page.goto("/");
    await page.getByLabel("Логин", { exact: true }).fill("demo");
    await page
      .getByLabel("Пароль", { exact: true })
      .fill("Demo login password 2026!");
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    await page.getByRole("button", { name: "Открыть Cloudflare" }).waitFor();

    await navigate(page, "API и MCP", mobile);
    await page
      .getByRole("heading", { name: "API и MCP", exact: true })
      .waitFor();
    await audit(page, "api-mcp-empty");

    // 1. Issue an MCP API token and verify SelectableValue boundary + live /api/mcp JSON-RPC.
    await page
      .getByRole("button", { name: "Выпустить токен", exact: true })
      .click();
    const createDialog = page.getByRole("dialog", {
      name: "Выпустить API-токен",
      exact: true,
    });
    await expect(createDialog).toBeVisible();
    await createDialog
      .getByLabel("Название токена", { exact: true })
      .fill("Claude Code E2E");
    await audit(page, "api-mcp-create-token-dialog");
    await createDialog
      .getByRole("button", { name: "Выпустить", exact: true })
      .click();

    const revealDialog = page.getByRole("dialog", {
      name: "API-токен выпущен",
      exact: true,
    });
    await expect(revealDialog).toBeVisible();
    await expect(
      revealDialog.locator("input,textarea,[contenteditable=true]"),
    ).toHaveCount(0);
    const tokenBox = revealDialog.getByRole("textbox", {
      name: "Новый API-токен",
      exact: true,
    });
    await expect(tokenBox).toHaveAttribute("aria-readonly", "true");
    const rawToken = ((await tokenBox.textContent()) ?? "").trim();
    expect(rawToken.startsWith("cst_")).toBe(true);
    await audit(page, "api-mcp-reveal-token-dialog");
    await revealDialog
      .getByRole("button", { name: "Готово", exact: true })
      .click();
    await expect(revealDialog).toBeHidden();

    // Verify the browser-issued token works directly against POST /api/mcp!
    const mcpSearch = await page.request.post("/api/mcp", {
      headers: { Authorization: `Bearer ${rawToken}` },
      data: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "search_records",
          arguments: { query: "Cloudflare" },
        },
      },
    });
    expect(mcpSearch.status()).toBe(200);
    const mcpJson = await mcpSearch.json();
    expect(mcpJson.result.isError).toBe(false);
    expect(JSON.parse(mcpJson.result.content[0].text).totalMatched).toBe(1);

    // 2. Connect mock infra-billing and import provider account + VPS service.
    await page
      .getByRole("button", { name: "Подключить infra-billing", exact: true })
      .click();
    const billingDialog = page.getByRole("dialog", {
      name: "Подключение infra-billing",
      exact: true,
    });
    await expect(billingDialog).toBeVisible();
    await billingDialog
      .getByLabel("Адрес панели infra-billing", { exact: true })
      .fill(mockBillingUrl);
    await billingDialog
      .getByLabel("API-токен infra-billing", { exact: true })
      .fill("SYNTHETIC-BROWSER-BILLING-KEY");
    await audit(page, "api-mcp-connect-billing-dialog");
    await billingDialog
      .getByRole("button", { name: "Проверить и сохранить", exact: true })
      .click();
    await expect(billingDialog).toBeHidden();
    await expect(page.getByText("490.00 RUB")).toBeVisible();
    await audit(page, "api-mcp-connected-billing");

    await page
      .getByRole("button", { name: "Импорт из infra-billing", exact: true })
      .click();
    const syncDialog = page.getByRole("dialog", {
      name: "Импорт из infra-billing",
      exact: true,
    });
    await expect(syncDialog).toBeVisible();
    await expect(syncDialog).toContainText("msk-edge-01 (Timeweb Cloud)");
    await audit(page, "api-mcp-sync-dialog");
    await syncDialog
      .getByRole("button", { name: "Создать записи (2)", exact: true })
      .click();
    await expect(syncDialog).toBeHidden();

    // 3. Navigate to vault records, verify attention InkGlyph on the account record, add a key, and push it to infra-billing!
    await navigate(page, "Все записи", mobile);
    const accountTitle = "Timeweb Cloud · Prod RU";
    const openAccountBtn = page.getByRole("button", {
      name: `Открыть ${accountTitle}`,
      exact: true,
    });
    await expect(openAccountBtn).toBeVisible();
    // Subtle InkGlyph indicates sync error on both records linked to that account.
    await expect(
      page.getByRole("img", {
        name: /Ошибка синхронизации в infra-billing: Token expired/,
      }),
    ).toHaveCount(2);
    await audit(page, "vault-with-billing-attention");

    await openAccountBtn.click();
    const detail = page.getByRole("dialog", {
      name: accountTitle,
      exact: true,
    });
    await expect(detail).toBeVisible();
    await expect(detail).toContainText("Биллинг · infra-billing");
    await expect(detail).toContainText("850.00 RUB");
    await audit(page, "detail-with-billing-card");

    // Edit the imported provider account record to add an API token, then push it to infra-billing!
    await detail
      .getByRole("button", { name: "Редактировать", exact: true })
      .click();
    const editor = page.getByRole("dialog", {
      name: "Редактировать запись",
      exact: true,
    });
    await expect(editor).toBeVisible();
    await editor
      .getByLabel("API-токен", { exact: true })
      .fill("SYNTHETIC-FRESH-TIMEWEB-KEY");
    await editor
      .getByRole("button", { name: "Сохранить изменения", exact: true })
      .click();
    await expect(editor).toBeHidden();

    const updatedDetail = page.getByRole("dialog", {
      name: accountTitle,
      exact: true,
    });
    await expect(updatedDetail).toBeVisible();
    await updatedDetail
      .getByRole("button", {
        name: "Обновить ключ в infra-billing",
        exact: true,
      })
      .click();
    const pushDialog = page.getByRole("dialog", {
      name: "Передать ключ в infra-billing",
      exact: true,
    });
    await expect(pushDialog).toBeVisible();
    await audit(page, "push-key-to-billing-dialog");
    await pushDialog
      .getByRole("button", { name: "Передать ключ", exact: true })
      .click();
    await expect(pushDialog).toBeHidden();
    expect(patchedPayloads).toEqual([{ token: "SYNTHETIC-FRESH-TIMEWEB-KEY" }]);

    await updatedDetail
      .getByRole("button", { name: "Закрыть сведения" })
      .click();

    // 4. Revoke the MCP token and verify /api/mcp immediately rejects it.
    await navigate(page, "API и MCP", mobile);
    await page
      .getByRole("button", {
        name: "Отозвать токен Claude Code E2E",
        exact: true,
      })
      .click();
    const revokeDialog = page.getByRole("dialog", {
      name: "Отозвать API-токен?",
      exact: true,
    });
    await expect(revokeDialog).toBeVisible();
    await revokeDialog
      .getByRole("button", { name: "Отозвать токен", exact: true })
      .click();
    await expect(revokeDialog).toBeHidden();

    const afterRevoke = await page.request.post("/api/mcp", {
      headers: { Authorization: `Bearer ${rawToken}` },
      data: { jsonrpc: "2.0", id: 2, method: "ping" },
    });
    expect(afterRevoke.status()).toBe(401);

    // 5. Verify audit log shows human-readable MCP/token/integration labels with token name and passes WCAG.
    await navigate(page, "Журнал действий", mobile);
    await expect(
      page.getByText("Выпущен API-токен MCP · токен «Claude Code E2E»"),
    ).toBeVisible();
    await expect(
      page.getByRole("cell", {
        name: "Ключ передан в infra-billing",
        exact: true,
      }),
    ).toBeVisible();
    await audit(page, "activity-with-mcp-events");
  } finally {
    await new Promise<void>((resolve) => {
      mockBilling.close(() => resolve());
    });
  }
});
