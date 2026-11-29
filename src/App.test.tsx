import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import App from "./App";

describe("App shell", () => {
  it("renders MyNotion onboarding title", () => {
    render(<App />);
    expect(screen.getByText("MyNotion")).toBeTruthy();
  });
});
