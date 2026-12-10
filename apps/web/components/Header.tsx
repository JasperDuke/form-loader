"use client";

import Image from "next/image";
import { BRAND_LOGO, BRAND_SHORT, PORTAL_NAME } from "@/lib/brand";
import type { Account } from "@/lib/workspace";
import { SignOut } from "./Account";

export type Tab = "panels" | "history" | "team" | "account";
const paths: Record<Tab, string> = {
  panels: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  history: "M3 11a9 9 0 1 1 2 7 M3 5v6h6 M12 7v5l3 2",
  team: "M3 20v-2a5 5 0 0 1 10 0v2 M16 13a5 5 0 0 1 5 5v2 M11 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M16 4a3 3 0 0 1 0 6",
  account: "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M4 21v-2a8 8 0 0 1 16 0v2",
};
export function Header({
  user,
  activeTab,
  titles,
  onTabChange,
}: {
  user: Account;
  activeTab: Tab;
  titles: Record<Tab, string>;
  onTabChange: (tab: Tab) => void;
}) {
  const tabs: Tab[] = [
    "panels",
    "history",
    ...(user.role === "admin" ? ["team" as Tab] : []),
    "account",
  ];
  return (
    <aside className="rail">
      <div className="brand">
        <span className="brand-mark">
          <Image src={BRAND_LOGO} width={22} height={24} alt="" priority />
        </span>
        <div>
          <strong>{BRAND_SHORT}</strong>
          <span className="brand-caption">{PORTAL_NAME}</span>
        </div>
      </div>
      <nav aria-label="Workspace navigation">
        {tabs.map((tab) => (
          <button
            key={tab}
            aria-current={activeTab === tab ? "page" : undefined}
            className={activeTab === tab ? "nav-active" : ""}
            onClick={() => onTabChange(tab)}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d={paths[tab]} />
            </svg>
            {titles[tab]}
          </button>
        ))}
      </nav>
      <div className="rail-footer">
        <span>{user.role === "admin" ? "Administrator" : "Member"}</span>
        <SignOut />
      </div>
    </aside>
  );
}
