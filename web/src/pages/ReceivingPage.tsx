import { useSearchParams } from "react-router-dom";
import { FileSpreadsheet, QrCode, SlidersHorizontal } from "lucide-react";
import { OrdersManager } from "../components/receiving/OrdersManager";
import { ScanWorkbench } from "../components/receiving/ScanWorkbench";
import { StockCountPanel } from "../components/receiving/StockCountPanel";

export function ReceivingPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get("tab");
  const tab: "scan" | "orders" | "count" =
    rawTab === "orders" || rawTab === "import" ? "orders" : rawTab === "count" ? "count" : "scan";

  return (
    <div>
      <div className="page-header">
        <div className="page-title-group">
          <h1 className="page-title">收货与盘点</h1>
          <p className="page-subtitle">
            连续扫立创料袋收货、导入立创商城订单 CSV 批量验收、旧库存扫码建档与实点盘盈盘亏
          </p>
        </div>
      </div>

      <div className="tabs">
        <button
          type="button"
          className={`tab-btn ${tab === "scan" ? "active" : ""}`}
          onClick={() => setSearchParams({ tab: "scan" })}
        >
          <QrCode size={15} />
          扫码收货工作台
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === "orders" ? "active" : ""}`}
          onClick={() => setSearchParams({ tab: "orders" })}
        >
          <FileSpreadsheet size={15} />
          订单与 CSV 导入
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === "count" ? "active" : ""}`}
          onClick={() => setSearchParams({ tab: "count" })}
        >
          <SlidersHorizontal size={15} />
          库存盘点
        </button>
      </div>

      {tab === "scan" && <ScanWorkbench />}
      {tab === "orders" && <OrdersManager defaultOpenImport={rawTab === "import"} />}
      {tab === "count" && <StockCountPanel />}
    </div>
  );
}
