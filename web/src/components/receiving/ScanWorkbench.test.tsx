import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../ToastContext";
import { ScanWorkbench } from "./ScanWorkbench";

describe("ScanWorkbench", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handles ambiguous scan labels, candidate rebinding, and multi-bag independence", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/orders")) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url.startsWith("/api/parts")) {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (url === "/api/scan/resolve") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (!body.selected_sku && body.label === "C1 / C2") {
          return new Response(
            JSON.stringify({
              status: "needs_review",
              candidates: ["C1", "C2"],
              sku: null,
              part: null,
              order_lines: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            status: "matched",
            candidates: ["C1"],
            sku: "C1",
            part: {
              id: 7,
              sku: "C1",
              name: "贴片电阻",
              model: "0603",
              package: "0603",
              quantity: 5,
            },
            order_lines: [
              {
                id: 11,
                order_id: 2,
                order_number: "PO-01",
                source_line: "1",
                sku: "C1",
                name: "贴片电阻",
                model: "0603",
                package: "0603",
                ordered: 10,
                received: 2,
                outstanding: 8,
                unit_price: "0.050000",
                line_total: null,
                received_amount: "0.100000",
                needs_price: false,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    });

    render(
      <MemoryRouter>
        <ToastProvider>
          <ScanWorkbench />
        </ToastProvider>
      </MemoryRouter>,
    );

    const input = screen.getByPlaceholderText(/扫入立创料袋条码/);
    fireEvent.change(input, { target: { value: "C1 / C2" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => {
      expect(screen.getByText(/标签中识别到多个候选 C 编号/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "绑定 C1" }));

    await waitFor(() => {
      expect(screen.getByText("PO-01")).toBeInTheDocument();
    });

    // Scan another bag of C1 -> should produce a second independent bag card
    fireEvent.change(input, { target: { value: "C1" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => {
      expect(screen.getByText("料袋 #2")).toBeInTheDocument();
      expect(screen.getByText("料袋 #1")).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalled();
  });
});
