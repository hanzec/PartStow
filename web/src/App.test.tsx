import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppRoutes } from "./App";
import { AuthGate } from "./components/AuthGate";
import { ToastProvider } from "./components/ToastContext";

describe("PartStow Web UI shell & auth gate", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders OAuth login prompt when /api/auth/me returns 401 for OAuth", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "Sign in at /api/auth/login" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );

    render(
      <MemoryRouter>
        <ToastProvider>
          <AuthGate>
            <AppRoutes />
          </AuthGate>
        </ToastProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("需要登录以访问库存")).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: /前往身份提供方登录/ })).toHaveAttribute(
      "href",
      "/api/auth/login",
    );
  });

  it("renders Inventory page and navigation when authenticated in local mode", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/auth/me")) {
        return new Response(JSON.stringify({ mode: "local", actor: "local" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.startsWith("/api/inventory/summary")) {
        return new Response(
          JSON.stringify({
            sku_count: 1,
            unavailable_sku_count: 0,
            quantity: 100,
            reserved: 10,
            available: 90,
            amount: "1.500000",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("/api/parts")) {
        return new Response(
          JSON.stringify([
            {
              id: 1,
              sku: "C25804",
              name: "10 kΩ 电阻",
              model: "0402WGF1002TCE",
              package: "0402",
              location: "A-01",
              quantity: 100,
              reserved: 10,
              available: 90,
              amount: "1.500000",
              latest_price: "0.015000",
              average_cost: "0.015000",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    });

    render(
      <MemoryRouter initialEntries={["/inventory"]}>
        <ToastProvider>
          <AuthGate>
            <AppRoutes />
          </AuthGate>
        </ToastProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("C25804")).toBeInTheDocument();
    });
    expect(screen.getByText("10 kΩ 电阻")).toBeInTheDocument();
    expect(screen.getAllByText("¥1.50").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("¥0.015").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("heading", { name: "库存总览" })).toBeInTheDocument();
  });
});
