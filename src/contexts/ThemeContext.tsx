import { createContext, useContext, useEffect, useState } from "react";
import { Theme } from "@/types/theme";
import { getAllThemes } from "@/data/themes";

type ThemeMode = "system" | "light" | "dark";

interface ThemeContextType {
  mode: ThemeMode;
  currentTheme: Theme;
  availableThemes: Theme[];
  setMode: (mode: ThemeMode) => void;
  setTheme: (theme: Theme) => void;
  updateThemeColors: (colors: Partial<Theme["colors"]>) => void;
  updateBranding: (branding: Partial<Theme["branding"]>) => void;
  resetTheme: () => void;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [mode, setMode] = useState<ThemeMode>(() => {
    const savedMode = localStorage.getItem("themeMode") as ThemeMode;
    return savedMode || "system";
  });

  const [currentTheme, setCurrentTheme] = useState<Theme>(() => {
    const savedTheme = localStorage.getItem("selectedTheme");
    if (savedTheme) {
      try {
        return JSON.parse(savedTheme);
      } catch (e) {
        console.error("Failed to parse saved theme:", e);
      }
    }
    return getAllThemes().find(t => t.id === "light-default") || getAllThemes()[0];
  });

  const [customThemes, setCustomThemes] = useState<Theme[]>(() => {
    const savedCustom = localStorage.getItem("customThemes");
    if (savedCustom) {
      try {
        return JSON.parse(savedCustom);
      } catch (e) {
        console.error("Failed to parse custom themes:", e);
      }
    }
    return [];
  });

  const availableThemes = [...getAllThemes(), ...customThemes];

  useEffect(() => {
    localStorage.setItem("themeMode", mode);
  }, [mode]);

  useEffect(() => {
    localStorage.setItem("selectedTheme", JSON.stringify(currentTheme));
  }, [currentTheme]);

  useEffect(() => {
    localStorage.setItem("customThemes", JSON.stringify(customThemes));
  }, [customThemes]);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

    const applyTheme = () => {
      const root = window.document.documentElement;

      // Determine actual theme based on mode
      let actualTheme: Theme;
      if (mode === "system") {
        const isDark = mediaQuery.matches;
        actualTheme = isDark
          ? availableThemes.find(t => t.isDark) || currentTheme
          : availableThemes.find(t => !t.isDark) || currentTheme;
      } else {
        actualTheme = mode === "dark"
          ? availableThemes.find(t => t.isDark) || currentTheme
          : availableThemes.find(t => !t.isDark) || currentTheme;
      }

      // Apply CSS classes
      root.classList.remove("light", "dark");
      root.classList.add(actualTheme.isDark ? "dark" : "light");

      // Apply CSS variables
      const colors = mode === "system" ? actualTheme.colors : currentTheme.colors;
      applyCSSVariables(colors, root);
    };

    applyTheme();

    const listener = () => applyTheme();
    mediaQuery.addEventListener("change", listener);
    return () => mediaQuery.removeEventListener("change", listener);
  }, [mode, currentTheme, availableThemes]);

  const setTheme = (theme: Theme) => {
    if (theme.isCustom) {
      setCustomThemes(prev => {
        const existing = prev.findIndex(t => t.id === theme.id);
        if (existing >= 0) {
          const updated = [...prev];
          updated[existing] = theme;
          return updated;
        }
        return [...prev, theme];
      });
    }
    setCurrentTheme(theme);
    // Switch mode to match the selected theme
    setMode(theme.isDark ? "dark" : "light");
  };

  const updateThemeColors = (colors: Partial<Theme["colors"]>) => {
    const updatedTheme = {
      ...currentTheme,
      id: currentTheme.isCustom ? currentTheme.id : `custom-${Date.now()}`,
      name: currentTheme.isCustom ? currentTheme.name : `${currentTheme.name} (Custom)`,
      isCustom: true,
      colors: { ...currentTheme.colors, ...colors },
    };
    setTheme(updatedTheme);
  };

  const updateBranding = (branding: Partial<Theme["branding"]>) => {
    const updatedTheme = {
      ...currentTheme,
      id: currentTheme.isCustom ? currentTheme.id : `custom-${Date.now()}`,
      name: currentTheme.isCustom ? currentTheme.name : `${currentTheme.name} (Custom)`,
      isCustom: true,
      branding: { ...currentTheme.branding, ...branding },
    };
    setTheme(updatedTheme);
  };

  const resetTheme = () => {
    const defaultTheme = getAllThemes().find(t => t.id === currentTheme.id) ||
      (currentTheme.isDark
        ? getAllThemes().find(t => t.id === "dark-default")
        : getAllThemes().find(t => t.id === "light-default"));

    if (defaultTheme) {
      setTheme(defaultTheme);
    }
  };

  return (
    <ThemeContext.Provider
      value={{
        mode,
        currentTheme,
        availableThemes,
        setMode,
        setTheme,
        updateThemeColors,
        updateBranding,
        resetTheme,
      }}
    >
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }

  const [isDarkMode, setIsDarkMode] = useState(false);
  const { mode, currentTheme } = context;

  useEffect(() => {
    const darkModeQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const updateTheme = () => {
      setIsDarkMode(
        mode === "dark" || (mode === "system" && darkModeQuery.matches)
      );
    };

    updateTheme();
    darkModeQuery.addEventListener("change", updateTheme);
    return () => darkModeQuery.removeEventListener("change", updateTheme);
  }, [mode]);

  return {
    ...context,
    isDarkMode,
  };
}

function applyCSSVariables(colors: Theme["colors"], root: HTMLElement) {
  const colorMap: Record<keyof Theme["colors"], string> = {
    backgroundLightest: "--background-lightest",
    backgroundLighter: "--background-lighter",
    background: "--background",
    backgroundDarker: "--background-darker",
    backgroundDarkest: "--background-darkest",
    foreground: "--foreground",
    cardForeground: "--card-foreground",
    popoverForeground: "--popover-foreground",
    primary: "--primary",
    primaryForeground: "--primary-foreground",
    secondary: "--secondary",
    secondaryForeground: "--secondary-foreground",
    muted: "--muted",
    mutedForeground: "--muted-foreground",
    accent: "--accent",
    accentForeground: "--accent-foreground",
    destructive: "--destructive",
    destructiveForeground: "--destructive-foreground",
    border: "--border",
    input: "--input",
    ring: "--ring",
    chart1: "--chart-1",
    chart2: "--chart-2",
    chart3: "--chart-3",
    chart4: "--chart-4",
    chart5: "--chart-5",
    sidebar: "--sidebar",
    sidebarForeground: "--sidebar-foreground",
    sidebarPrimary: "--sidebar-primary",
    sidebarPrimaryForeground: "--sidebar-primary-foreground",
    sidebarAccent: "--sidebar-accent",
    sidebarAccentForeground: "--sidebar-accent-foreground",
    sidebarBorder: "--sidebar-border",
    sidebarRing: "--sidebar-ring",
  };

  Object.entries(colorMap).forEach(([key, cssVar]) => {
    if (colors[key as keyof Theme["colors"]]) {
      root.style.setProperty(cssVar, colors[key as keyof Theme["colors"]]);
    }
  });
}
