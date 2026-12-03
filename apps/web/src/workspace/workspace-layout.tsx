import { type MouseEventHandler, type ReactNode, type Ref, useRef, useState } from "react";

import { blackOrder, Box, Button, Link, OrderIcon, Stack, Typography } from "@awp/platform-ui";

import type { Section } from "./navigation.ts";

type Crumb = Readonly<{ label: string; href?: string }>;
export function WorkspaceLayout({
  path,
  crumbs,
  items,
  extras = [],
  showExtras = false,
  badgeLabel = "QA КОМАНДА",
  headerActions,
  sidebarFooter,
  children,
  onClickCapture,
  mainRef,
}: Readonly<{
  path: string;
  crumbs: readonly Crumb[];
  items: readonly Section[];
  extras?: readonly Section[];
  showExtras?: boolean;
  badgeLabel?: string;
  headerActions?: ReactNode;
  sidebarFooter?: ReactNode;
  children: ReactNode;
  onClickCapture?: MouseEventHandler;
  mainRef?: Ref<HTMLElement>;
}>) {
  const [navigationWidth, setNavigationWidth] = useState(202);
  const navigationResize = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(
    null,
  );
  return (
    <Box
      onClickCapture={onClickCapture}
      sx={{
        minHeight: "100vh",
        border: "1px solid #51483f",
        display: "grid",
        gridTemplateColumns: { xs: "minmax(0, 1fr)", md: `${navigationWidth}px minmax(0, 1fr)` },
        gridTemplateRows: { xs: "auto auto 1fr", md: "auto 1fr" },
        gridTemplateAreas: { xs: '"header" "nav" "main"', md: '"nav header" "nav main"' },
      }}
    >
      <Box
        component="header"
        sx={{
          gridArea: "header",
          bgcolor: "#141316",
          borderBottom: "1px solid #373136",
          px: { xs: "15px", md: "26px" },
          minHeight: 49,
          position: "sticky",
          top: 0,
          zIndex: 10,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          columnGap: 2,
          py: { xs: 0.75, md: 0 },
        }}
      >
        <Stack
          component="nav"
          aria-label="Путь страницы"
          direction="row"
          spacing={1}
          sx={{ alignItems: "center", fontSize: 11, color: "text.secondary", flexWrap: "wrap" }}
        >
          {crumbs.map((crumb, index) => (
            <Stack
              key={`${index}:${crumb.label}`}
              direction="row"
              spacing={1}
              sx={{ alignItems: "center" }}
            >
              {index > 0 && (
                <Typography aria-hidden="true" variant="caption">
                  /
                </Typography>
              )}
              {crumb.href ? (
                <Link href={crumb.href} variant="caption" color="inherit">
                  {crumb.label}
                </Link>
              ) : (
                <Typography variant="caption" aria-current="page">
                  {crumb.label}
                </Typography>
              )}
            </Stack>
          ))}
        </Stack>
        <Stack
          direction="row"
          spacing={2}
          sx={{ alignItems: "center", flexWrap: "wrap", maxWidth: "100%" }}
        >
          {headerActions}
        </Stack>
      </Box>
      <Box
        component="nav"
        aria-label="Основная навигация"
        sx={{
          gridArea: "nav",
          p: { xs: "12px 15px", md: "28px 17px 20px" },
          background: blackOrder.navigationBackground,
          color: blackOrder.navText,
          borderRight: { md: "1px solid #48413c" },
          borderBottom: { xs: "1px solid #48413c", md: 0 },
          minWidth: 0,
          position: { md: "sticky" },
          top: 0,
          height: { md: "100vh" },
          overflowY: { md: "auto" },
          alignSelf: "start",
        }}
      >
        <Box
          role="separator"
          aria-label="Изменить ширину меню"
          aria-orientation="vertical"
          aria-valuemin={172}
          aria-valuemax={400}
          aria-valuenow={navigationWidth}
          tabIndex={0}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            navigationResize.current = {
              pointerId: event.pointerId,
              startX: event.clientX,
              startWidth: navigationWidth,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const resize = navigationResize.current;
            if (resize?.pointerId === event.pointerId)
              setNavigationWidth(
                Math.min(400, Math.max(172, resize.startWidth + event.clientX - resize.startX)),
              );
          }}
          onPointerUp={(event) => {
            if (navigationResize.current?.pointerId === event.pointerId)
              navigationResize.current = null;
          }}
          onPointerCancel={() => {
            navigationResize.current = null;
          }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            setNavigationWidth((width) =>
              Math.min(400, Math.max(172, width + (event.key === "ArrowRight" ? 10 : -10))),
            );
          }}
          sx={{
            display: { xs: "none", md: "block" },
            position: "absolute",
            top: 0,
            right: 0,
            width: 10,
            height: "100%",
            cursor: "col-resize",
            touchAction: "none",
            zIndex: 1,
            "&:hover, &:focus-visible": { backgroundColor: "rgba(195, 173, 132, 0.3)" },
          }}
        />
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", color: blackOrder.navText }}>
          <OrderIcon size={18} />
          <Typography
            sx={{
              fontFamily: blackOrder.headingFont,
              fontSize: 22,
              fontWeight: 500,
              letterSpacing: 0.8,
            }}
          >
            Платформа
          </Typography>
        </Stack>
        <Typography
          sx={{
            fontSize: 11,
            letterSpacing: 2,
            color: "#b9a88b",
            mt: "5px",
            mb: "28px",
            display: { xs: "none", md: "block" },
          }}
        >
          АРХИВ ЧЁРНОГО ОРДЕНА
        </Typography>
        <Box
          sx={{
            display: { xs: "none", md: "block" },
            textAlign: "center",
            border: "1px solid #5a5147",
            borderRadius: "50% 50% 0 0 / 64% 64% 0 0",
            p: "34px 8px 17px",
            mx: "8px",
            mb: "26px",
            background: "radial-gradient(ellipse at bottom, #372029 0%, #111014 68%)",
            boxShadow: "inset 0 0 0 5px #111014, inset 0 0 0 6px #393239",
          }}
        >
          <Box sx={{ color: "#c6b38e", mb: "12px", display: "flex", justifyContent: "center" }}>
            <OrderIcon kind="shield" size={14} />
          </Box>
          <Typography
            sx={{ fontSize: 13, fontWeight: 500, letterSpacing: 3, overflowWrap: "anywhere" }}
          >
            {badgeLabel}
          </Typography>
          <Typography
            variant="caption"
            sx={{ color: blackOrder.navMuted, display: "block", mt: "3px" }}
          >
            Все проекты
          </Typography>
        </Box>
        <Stack
          direction={{ xs: "row", md: "column" }}
          spacing={0}
          sx={{ flexWrap: { xs: "wrap", md: "nowrap" }, gap: "3px", mt: { xs: 1, md: 0 } }}
        >
          {items.map((section) => {
            const selected = path === section.path;
            return (
              <Button
                key={section.path}
                component="a"
                href={section.path}
                aria-current={selected ? "page" : undefined}
                sx={{
                  justifyContent: "flex-start",
                  textAlign: "left",
                  gap: "9px",
                  p: "10px 9px",
                  fontSize: 13,
                  fontWeight: 400,
                  "&.MuiButton-root": {
                    color: selected ? blackOrder.navText : blackOrder.navMuted,
                  },
                  background: selected
                    ? "linear-gradient(90deg, #3c232b, transparent)"
                    : "transparent",
                  borderLeft: "2px solid",
                  borderColor: selected ? "#c3ad84" : "transparent",
                }}
              >
                <OrderIcon
                  kind={
                    section.path === "/"
                      ? "overview"
                      : section.path === "/qa/queue"
                        ? "queue"
                        : section.path === "/projects"
                          ? "project"
                          : section.path === "/help"
                            ? "help"
                            : "request"
                  }
                  size={16}
                />
                {section.label}
              </Button>
            );
          })}
        </Stack>
        {showExtras && (
          <Box
            component="details"
            sx={{
              mt: 2,
              fontSize: 11,
              "& summary": { fontWeight: 400, color: blackOrder.navMuted },
            }}
          >
            <summary>Дополнительно</summary>
            <Stack spacing={0.5}>
              {extras.map((section) => (
                <Button
                  key={section.path}
                  href={section.path}
                  aria-current={path === section.path ? "page" : undefined}
                  sx={{ justifyContent: "flex-start", textAlign: "left", fontSize: 11, px: 1 }}
                >
                  {section.label}
                </Button>
              ))}
            </Stack>
          </Box>
        )}
        {sidebarFooter}
      </Box>
      <Box
        component="main"
        ref={mainRef}
        tabIndex={-1}
        sx={{
          gridArea: "main",
          p: { xs: "18px 15px", md: "26px" },
          minWidth: 0,
          overflowWrap: "anywhere",
          background: blackOrder.contentBackground,
          "&:focus": { outline: "none" },
        }}
      >
        {children}
      </Box>
    </Box>
  );
}
