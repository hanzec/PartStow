import fs from "node:fs";
import { expect, test } from "@playwright/test";

test.describe("PartStow Web UI end-to-end workflows", () => {
  test("full warehouse receiving, continuous bag scan, BOM resolution, dual-project reservation, issue/return, assets, and plugin pairing", async ({
    page,
  }) => {
    const navLink = (name: string) =>
      page.getByRole("complementary", { name: "主导航" }).getByRole("link", { name });

    // 1. Open root -> redirects to /inventory in local mode
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "库存总览" })).toBeVisible();

    // 2. Import an LCSC order CSV with 20 pcs of C25804
    await navLink("导入商城订单").click();
    await expect(page.getByRole("heading", { name: "收货与盘点" })).toBeVisible();

    await page.getByRole("button", { name: "直接粘贴 CSV 文本" }).click();
    await page
      .locator("#order-csv-textarea")
      .fill(
        "订单编号,行号,立创商品编号,商品名称,型号,封装,订购数量,成交单价\nSO-E2E-01,1,C25804,10k电阻,0402WGF1002TCE,0402,20,0.015",
      );

    await page.locator("#btn-preview-order-import").click();
    await expect(page.getByText("新增 1 行")).toBeVisible();
    await page.locator("#btn-confirm-order-import").click();
    await expect(page.getByText("订单已确认导入！")).toBeVisible();

    // 3. Switch to continuous Scan Workbench: scan C25804 twice as two separate bags (8 + 12 = 20)
    await page.getByRole("button", { name: "扫码收货工作台" }).click();

    await page.locator("#scan-label-input").fill("商品编号：C25804");
    await page.locator("#btn-scan-add").click();
    await expect(page.getByText("料袋 #1")).toBeVisible();

    await page.locator("#scan-label-input").fill("C25804");
    await page.locator("#btn-scan-add").click();
    await expect(page.getByText("料袋 #2")).toBeVisible();

    // Bag #2 (top card) = 12 pcs, Bag #1 (bottom card) = 8 pcs
    const bagCards = page.locator(".bag-card");
    await bagCards.nth(0).locator('input[type="number"]').fill("12");
    await bagCards.nth(0).getByRole("button", { name: "确认本袋入账" }).click();
    await expect(bagCards.nth(0)).toContainText("订单 SO-E2E-01 已收 12 颗");

    await bagCards.nth(1).locator('input[type="number"]').fill("8");
    await bagCards.nth(1).getByRole("button", { name: "确认本袋入账" }).click();
    await expect(bagCards.nth(1)).toContainText("订单 SO-E2E-01 已收 8 颗");

    // 4. Verify Inventory & Part Detail (Purchase records + Stock ledger)
    await navLink("库存总览").click();
    const rowC25804 = page.locator("tbody tr", { hasText: "C25804" });
    await expect(rowC25804).toBeVisible();
    await expect(rowC25804).toContainText("20");
    await expect(rowC25804).toContainText("¥0.30");

    await rowC25804.locator("a", { hasText: "C25804" }).click();
    await expect(page.getByRole("heading", { name: /C25804/ })).toBeVisible();
    await expect(page.getByText("购买与入库记录 (2)")).toBeVisible();

    // Also create C1001 and receive 10 pcs @ ¥2.00 then correct price to ¥1.00
    await navLink("库存总览").click();
    await page.locator("#btn-new-part").click();
    await page.locator("#part-sku-input").fill("C1001");
    await page.locator("#part-name-input").fill("LDO 稳压芯片");
    await page.locator("#part-package-input").fill("SOT-23");
    await page.getByRole("button", { name: "创建元件" }).click();

    const rowC1001 = page.locator("tbody tr", { hasText: "C1001" });
    await rowC1001.getByRole("button", { name: "入库" }).click();
    await page.locator("#receive-qty-input").fill("10");
    await page.locator("#receive-price-input").fill("2.00");
    await page.getByRole("button", { name: "确认入账" }).click();
    await expect(rowC1001).toContainText("¥20.00");

    await rowC1001.locator("a", { hasText: "C1001" }).click();
    await page.getByRole("button", { name: "更正价格" }).click();
    await page.locator("#correct-price-value").fill("1.00");
    await page.locator("#correct-price-reason").fill("核对发票单价");
    await page.getByRole("button", { name: "确认更正" }).click();
    await expect(page.getByText("¥10.00").first()).toBeVisible();

    // 5. Projects, Versions, BOM Import with Issue Resolution, Dual-Project Contention & Purchase CSV
    await navLink("项目与版本").click();
    await page.locator("#btn-new-project").click();
    await page.locator("#project-name-input").fill("甲项目");
    await page.getByRole("button", { name: "确认创建" }).click();

    await page.locator("#btn-new-version").click();
    await page.locator("#version-code-input").fill("Rev A");
    await page.getByRole("button", { name: "创建版本" }).click();

    await page.locator("#btn-new-version").click();
    await page.locator("#version-code-input").fill("Rev B");
    await page.getByRole("button", { name: "创建版本" }).click();

    await page.getByRole("button", { name: "Rev A" }).click();
    await page.getByRole("button", { name: "BOM 快照与制作批次" }).click();
    await page.locator("#btn-import-bom").click();
    await page
      .locator("#bom-csv-textarea")
      .fill("立创商品编号,位号,DNP,数量,名称\nC1001,\"U1,U2,U3\",no,3,LDO\n,U4,no,1,待补料号LDO");
    await page.getByRole("button", { name: "确认导入 BOM 快照" }).click();

    await expect(page.getByText("1 项待核对")).toBeVisible();
    await page.getByRole("button", { name: "修复待核对项" }).click();
    await page.locator('input[list="partstow-sku-datalist"]').first().fill("C1001");
    await page.locator("#btn-save-bom-resolve").click();

    await expect(page.getByText("已核对就绪")).toBeVisible();
    await page.getByRole("button", { name: "备料与开批" }).first().click();
    await page.locator("#plan-sets-input").fill("1");
    await page.locator("#plan-batch-name-input").fill("甲批次");
    await page.locator("#btn-confirm-create-batch").click();
    await expect(page.getByRole("heading", { name: /甲批次/ })).toBeVisible();

    await page.locator("#btn-max-reserve-all").click();
    await expect(page.locator("tbody tr", { hasText: "C1001" }).first()).toContainText("4");

    // Project B ("乙项目")
    await navLink("项目与版本").click();
    await page.locator("#btn-new-project").click();
    await page.locator("#project-name-input").fill("乙项目");
    await page.getByRole("button", { name: "确认创建" }).click();

    await page.locator("#btn-new-version").click();
    await page.locator("#version-code-input").fill("Rev A");
    await page.getByRole("button", { name: "创建版本" }).click();

    await page.getByRole("button", { name: "BOM 快照与制作批次" }).click();
    await page.locator("#btn-import-bom").click();
    await page
      .locator("#bom-csv-textarea")
      .fill("立创商品编号,是否装配,数量\nC1001,是,3\nC25804,是,1");
    await page.getByRole("button", { name: "确认导入 BOM 快照" }).click();

    await page.getByRole("button", { name: "备料与开批" }).first().click();
    await page.locator("#plan-sets-input").fill("3");
    await page.locator("#plan-batch-name-input").fill("乙批次");
    await page.locator("#btn-confirm-create-batch").click();

    const rowB_C1001 = page.locator("tbody tr", { hasText: "C1001" }).first();
    await expect(rowB_C1001).toContainText("9");
    await expect(rowB_C1001).toContainText("6");
    await expect(rowB_C1001).toContainText("3");

    await page.locator("#btn-max-reserve-all").click();
    const downloadPromise = page.waitForEvent("download");
    await page.locator("#btn-download-purchase-csv").click();
    const download = await downloadPromise;
    const csvFilePath = await download.path();
    expect(csvFilePath).toBeTruthy();
    const csvContent = fs.readFileSync(csvFilePath!, "utf-8").replace(/^\ufeff/, "").trim();
    expect(csvContent).toBe("立创商品编号,需购数量\r\nC1001,3");

    await page.locator("#btn-multi-issue-mode").click();
    await page.locator("#btn-confirm-multi-issue").click();
    await expect(page.locator("tbody tr", { hasText: "C1001" }).first()).toContainText("6");

    await page.locator("tbody tr", { hasText: "C1001" }).first().getByRole("button", { name: "退料" }).click();
    await page.locator("#return-qty-input").fill("1");
    await page.getByRole("button", { name: "确认按原单退回" }).click();
    await page.locator("#btn-close-batch").click();
    await page.locator("#btn-confirm-end-batch").click();
    await expect(page.getByText("已结批", { exact: true })).toBeVisible();

    // 6. Verify Stock Count 409 conflict alert when counting below 甲项目's 4 reserved
    await navLink("收货与盘点").click();
    await page.getByRole("button", { name: "库存盘点" }).click();
    await page.locator("tbody tr", { hasText: "C1001" }).getByRole("button", { name: "选择" }).click();
    await page.locator("#panel-count-qty").fill("2");
    await page.locator("#panel-count-reason").fill("抽盘核对");
    await page.locator("#btn-submit-stock-count").click();
    await expect(page.getByText(/受影响预留/)).toBeVisible();

    // 7. Project Assets: PCB & Stencil Cross-Version Sharing
    await navLink("项目与版本").click();
    await page.getByRole("link", { name: "甲项目" }).click();
    await page.getByRole("button", { name: "Rev A" }).click();
    await page.getByRole("button", { name: "PCB 打样与钢网资产" }).click();

    await page.locator("#btn-create-asset").click();
    await page.locator("#asset-kind-select").selectOption("pcb");
    await page.locator("#asset-sku-input").fill("PCB-001");
    await page.locator("#asset-name-input").fill("甲项目裸板");
    await page.getByRole("button", { name: "确认建档" }).click();

    const pcbRow = page.locator("tbody tr", { hasText: "PCB-001" }).first();
    await pcbRow.getByRole("button", { name: "收货" }).click();
    await page.locator("#asset-receive-qty").fill("5");
    await page.locator("#asset-receive-amount").fill("50.00");
    await page.getByRole("button", { name: "确认收货入库" }).click();
    await expect(pcbRow).toContainText("5 片");

    await pcbRow.getByRole("button", { name: "领用" }).click();
    await page.locator("#asset-use-qty").fill("2");
    await page.getByRole("button", { name: "确认登记" }).click();
    await expect(pcbRow).toContainText("3 片");

    await page.locator("#btn-create-asset").click();
    await page.locator("#asset-kind-select").selectOption("stencil");
    await page.locator("#asset-sku-input").fill("STENCIL-001");
    await page.locator("#asset-name-input").fill("激光钢网");
    await page.getByRole("button", { name: "确认建档" }).click();

    const stencilRow = page.locator("tbody tr", { hasText: "STENCIL-001" }).first();
    await stencilRow.getByRole("button", { name: "收货" }).click();
    await page.locator("#asset-receive-qty").fill("1");
    await page.locator("#asset-receive-amount").fill("30.00");
    await page.getByRole("button", { name: "确认收货入库" }).click();

    await stencilRow.getByRole("button", { name: "适用版本" }).click();
    await page.locator("#stencil-scope-form label", { hasText: "Rev B" }).locator("input").check();
    await page.getByRole("button", { name: "保存适用版本" }).click();

    await stencilRow.getByRole("button", { name: "记使用" }).click();
    await page.locator("#asset-use-qty").fill("1");
    await page.getByRole("button", { name: "确认登记" }).click();
    await expect(stencilRow).toContainText("1 张");

    await expect(page.getByText("¥80.00").first()).toBeVisible();
    await page.getByRole("button", { name: "Rev B" }).click();
    await expect(page.getByText("¥0.00").first()).toBeVisible();
    await expect(page.getByText("STENCIL-001").first()).toBeVisible();

    // 8. Plugin Token Issuance & Revocation in Settings
    await navLink("设置与插件").click();
    await page.locator("#btn-create-plugin-token").click();
    await page.locator("#plugin-token-name-input").fill("E2E EasyEDA Pro");
    await page.getByRole("button", { name: "确认签发" }).click();
    await expect(page.locator("#issued-plugin-token-secret")).toContainText("ps_");
    await page.getByRole("button", { name: "撤销令牌" }).first().click();
    await expect(page.getByText("已撤销", { exact: true })).toBeVisible();

    // 9. Mobile Viewport Responsive Check
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/receiving?tab=scan");
    await expect(page.locator(".mobile-bar")).toBeVisible();
    const docOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(docOverflow).toBe(false);
  });

  test("order detail batch checkoff (missing price & zero price), ambiguous scan opening stock, usage comparison, and pre-issue batch revision", async ({
    page,
  }) => {
    const navLink = (name: string) =>
      page.getByRole("complementary", { name: "主导航" }).getByRole("link", { name });

    await page.goto("/");

    // 1. Import an order CSV with one missing-price line (C3001) and one free sample line (C3002, price 0)
    await navLink("导入商城订单").click();
    await page.getByRole("button", { name: "直接粘贴 CSV 文本" }).click();
    await page
      .locator("#order-csv-textarea")
      .fill(
        "订单编号,行号,立创商品编号,订购数量,成交单价\nSO-PRICE-1,1,C3001,10,\nSO-PRICE-1,2,C3002,5,0",
      );
    await page.locator("#btn-preview-order-import").click();
    await expect(page.getByText("待补价 1 行")).toBeVisible();
    await page.locator("#btn-confirm-order-import").click();

    await page.getByRole("link", { name: /打开订单 #/ }).click();
    await expect(page.getByRole("heading", { name: /SO-PRICE-1/ })).toBeVisible();

    // Fill missing price for C3001 (0.50) and check zero-price confirmation for C3002
    const row3001 = page.locator("tbody tr", { hasText: "C3001" }).first();
    await row3001.locator('input[placeholder="补录单价 (元)"]').fill("0.50");
    await row3001.locator('input[type="number"]').fill("4");

    const row3002 = page.locator("tbody tr", { hasText: "C3002" }).first();
    await row3002.locator('input[type="checkbox"]').first().check();
    await row3002.getByLabel("确认零元").check();

    await page.locator("#btn-confirm-order-receipts").click();
    await expect(page.getByText("1 行待收货")).toBeVisible();
    await expect(page.locator("tbody tr", { hasText: "C3001" }).first()).toContainText("¥2.00");

    // 2. Scan Workbench: ambiguous label "C3001 / C3999" -> bind to C3999 (new SKU) -> register opening stock
    await navLink("扫码收货").click();
    await page.locator("#scan-label-input").fill("C3001 / C3999");
    await page.locator("#btn-scan-add").click();
    await page.getByRole("button", { name: "绑定 C3999" }).click();
    await page.getByRole("button", { name: "旧库存期初建档" }).click();
    const firstBag = page.locator(".bag-card").first();
    await firstBag.locator('input[placeholder="名称"]').fill("期初旧晶振");
    await firstBag.locator('input[type="number"]').fill("6");
    await firstBag.locator('input[placeholder="免费填 0"]').fill("1.20");
    await firstBag.getByRole("button", { name: "确认本袋入账" }).click();
    await expect(firstBag).toContainText("期初建档 +6 颗");

    // 3. Project with Rev A & Rev B -> Snapshot Diff + Batch Plan Revision + Version Usage Comparison
    await navLink("项目与版本").click();
    await page.locator("#btn-new-project").click();
    await page.locator("#project-name-input").fill("对比测试板");
    await page.getByRole("button", { name: "确认创建" }).click();

    await page.locator("#btn-new-version").click();
    await page.locator("#version-code-input").fill("Rev A");
    await page.getByRole("button", { name: "创建版本" }).click();

    await page.locator("#btn-new-version").click();
    await page.locator("#version-code-input").fill("Rev B");
    await page.getByRole("button", { name: "创建版本" }).click();

    // On Rev A: import two BOM snapshots, diff them, create batch, revise sets 2 -> 1 before issuing, then issue
    await page.getByRole("button", { name: "Rev A" }).click();
    await page.getByRole("button", { name: "BOM 快照与制作批次" }).click();

    await page.locator("#btn-import-bom").click();
    await page.locator("#bom-csv-textarea").fill("立创商品编号,是否装配,数量\nC3001,是,1");
    await page.getByRole("button", { name: "确认导入 BOM 快照" }).click();

    await page.locator("#btn-import-bom").click();
    await page.locator("#bom-csv-textarea").fill("立创商品编号,是否装配,数量\nC3001,是,2");
    await page.getByRole("button", { name: "确认导入 BOM 快照" }).click();

    await page.getByRole("button", { name: "备料与开批" }).first().click();
    await page.locator("#plan-sets-input").fill("2");
    await page.locator("#btn-confirm-create-batch").click();

    // Reserve all 4 C3001, then revise sets from 2 -> 1 (reservation auto-clamps to 2)
    await page.locator("#btn-max-reserve-all").click();
    await page.getByRole("button", { name: "调整套数 / 切换快照" }).click();
    await page.locator('#edit-batch-form input[type="number"]').fill("1");
    await page.getByRole("button", { name: "确认更新批次" }).click();
    await expect(page.locator("tbody tr", { hasText: "C3001" }).first()).toContainText("2");

    // Issue 2 pcs of C3001 for Rev A
    await page.locator("tbody tr", { hasText: "C3001" }).first().getByRole("button", { name: "领料" }).click();
    await page.locator("#single-issue-qty").fill("2");
    await page.getByRole("button", { name: "确认领料" }).click();

    // Go back to project -> Rev B -> create batch -> issue 1 pc -> compare Rev A vs Rev B usage
    await page.getByRole("link", { name: "对比测试板" }).click();
    await page.getByRole("button", { name: "Rev B" }).click();
    await page.getByRole("button", { name: "BOM 快照与制作批次" }).click();
    await page.locator("#btn-import-bom").click();
    await page.locator("#bom-csv-textarea").fill("立创商品编号,是否装配,数量\nC3001,是,1");
    await page.getByRole("button", { name: "确认导入 BOM 快照" }).click();

    await page.getByRole("button", { name: "备料与开批" }).first().click();
    await page.locator("#plan-sets-input").fill("1");
    await page.locator("#btn-confirm-create-batch").click();
    await page.locator("tbody tr", { hasText: "C3001" }).first().getByRole("button", { name: "领料" }).click();
    await page.locator("#single-issue-qty").fill("1");
    await page.getByRole("button", { name: "确认领料" }).click();

    await page.getByRole("link", { name: "对比测试板" }).click();
    await page.getByRole("button", { name: /全部版本汇总/ }).click();
    await page.getByRole("button", { name: "开始对比" }).click();
    await expect(page.getByText("2 颗 · ¥1.00")).toBeVisible();
    await expect(page.getByText("1 颗 · ¥0.50")).toBeVisible();
  });

  test("desktop chrome adapts viewport with back/forward/reload navigation and statusbar", async ({ page }) => {
    await page.goto("/inventory?desktop=1");

    const titlebar = page.locator(".desktop-titlebar");
    const statusbar = page.getByRole("status", { name: "桌面连接状态栏" });
    await expect(titlebar).toBeVisible();
    await expect(statusbar).toBeVisible();
    await expect(statusbar).toContainText("桌面预览模式 · HTTP API");

    await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", "/static/logo.svg");
    const visibleLogos = page.locator('img[alt="PartStow Logo"]:visible');
    const logoCount = await visibleLogos.count();
    expect(logoCount).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < logoCount; i += 1) {
      const logoImg = visibleLogos.nth(i);
      await expect(logoImg).toHaveAttribute("src", "/static/logo.svg");
      const loaded = await logoImg.evaluate(
        (el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0,
      );
      expect(loaded).toBe(true);
    }

    const svgRes = await page.request.get("/static/logo.svg");
    expect(svgRes.status()).toBe(200);
    expect(svgRes.headers()["content-type"]).toContain("svg");
    const pngRes = await page.request.get("/static/logo.png");
    expect(pngRes.status()).toBe(200);
    expect(pngRes.headers()["content-type"]).toContain("png");
    const missingStaticRes = await page.request.get("/static/missing.svg");
    expect(missingStaticRes.status()).toBe(404);

    const backBtn = page.getByRole("button", { name: "后退" });
    const forwardBtn = page.getByRole("button", { name: "前进" });
    const reloadBtn = page.getByRole("button", { name: "刷新当前视图" });

    await expect(backBtn).toBeDisabled();
    await expect(forwardBtn).toBeDisabled();

    await page.getByRole("link", { name: /项目与版本/ }).click();
    await expect(page).toHaveURL(/\/projects/);
    await expect(titlebar).toContainText("项目与BOM管理");
    await expect(backBtn).toBeEnabled();

    await page.getByRole("link", { name: /设置与插件/ }).click();
    await expect(page).toHaveURL(/\/settings/);
    await expect(titlebar).toContainText("认证、接口令牌与系统诊断");

    await backBtn.click();
    await expect(page).toHaveURL(/\/projects/);
    await expect(forwardBtn).toBeEnabled();

    await forwardBtn.click();
    await expect(page).toHaveURL(/\/settings/);

    const healthPromise = page.waitForResponse((res) => res.url().endsWith("/health") && res.status() === 200);
    await reloadBtn.click();
    await healthPromise;
    await expect(page.getByText("/health 正常")).toBeVisible();
    await expect(page.getByText("外部配置文件与数据库连接")).toBeVisible();
    await page.locator("#btn-select-mysql").click();
    await page.locator("#mysql-host-input").fill("db.example");
    await page.locator("#mysql-pass-input").fill("p@ss123");
    await expect(page.locator("#db-url-input")).toHaveValue(
      "mysql+pymysql://partstow:p%40ss123@db.example:3306/partstow?charset=utf8mb4",
    );

    await page.goto("/inventory?desktop=0");
    await expect(titlebar).toHaveCount(0);
    await expect(statusbar).toHaveCount(0);
  });
});
