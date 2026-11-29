"use client";

import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, ChevronsUpDownIcon, Plus, SearchIcon } from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { queryKeys } from "@/lib/query-keys";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

type PredefinedService = { id: number; name: string };

/**
 * Searchable service picker for invoice line items.
 * Filters the predefined_services catalog as you type; can also add a new service.
 */
export function PredefinedServiceSelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (name: string) => void;
  disabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const deferredQuery = useDeferredValue(query.trim().toLowerCase());
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const { data: catalog = [] } = useQuery<PredefinedService[]>({
    queryKey: queryKeys.predefinedServices.all,
    queryFn: () => apiClient.get<PredefinedService[]>("/api/predefined-services"),
  });

  const filtered = useMemo(() => {
    if (!deferredQuery) return catalog;
    return catalog.filter((service) => service.name.toLowerCase().includes(deferredQuery));
  }, [catalog, deferredQuery]);

  const exactMatch = useMemo(
    () => catalog.some((service) => service.name.toLowerCase() === deferredQuery),
    [catalog, deferredQuery]
  );

  const canAddNew = deferredQuery.length > 0 && !exactMatch;
  const optionCount = filtered.length + (canAddNew ? 1 : 0);

  const addMutation = useMutation({
    mutationFn: (name: string) =>
      apiClient.post<PredefinedService>("/api/predefined-services", { name }),
    onSuccess: (created) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.predefinedServices.all });
      onChange(created.name);
      setOpen(false);
      setQuery("");
      setHighlight(0);
    },
  });

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setHighlight(0);
    const t = window.setTimeout(() => searchRef.current?.focus(), 10);
    return () => window.clearTimeout(t);
  }, [open]);

  useEffect(() => {
    setHighlight(0);
  }, [deferredQuery]);

  useEffect(() => {
    if (!open) return;
    const active = listRef.current?.querySelector<HTMLElement>("[data-active='true']");
    active?.scrollIntoView({ block: "nearest" });
  }, [highlight, open, filtered.length, canAddNew]);

  const selectService = (name: string) => {
    onChange(name);
    setOpen(false);
    setQuery("");
    setHighlight(0);
  };

  const addNewService = () => {
    const name = query.trim();
    if (!name || addMutation.isPending) return;
    addMutation.mutate(name);
  };

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (optionCount === 0) return;
      setHighlight((prev) => (prev + 1) % optionCount);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (optionCount === 0) return;
      setHighlight((prev) => (prev - 1 + optionCount) % optionCount);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (highlight < filtered.length) {
        selectService(filtered[highlight].name);
        return;
      }
      if (canAddNew) addNewService();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={(next) => !disabled && setOpen(next)}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            className={cn(
              "h-8 w-full justify-between gap-2 px-2.5 font-normal",
              !value && "text-muted-foreground"
            )}
          >
            <span className="truncate text-left">{value || "Select a service…"}</span>
            <ChevronsUpDownIcon className="size-4 shrink-0 opacity-50" />
          </Button>
        }
      />
      <PopoverContent
        align="start"
        sideOffset={4}
        className="w-[min(24rem,var(--anchor-width,24rem))] min-w-[16rem] p-0"
      >
        <div className="flex items-center gap-2 border-b px-2 py-1.5">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKeyDown}
            placeholder="Search services…"
            aria-label="Search services"
            className="h-8 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </div>

        <div ref={listRef} className="max-h-56 overflow-y-auto p-1" role="listbox">
          {filtered.map((service, index) => {
            const selected = service.name === value;
            const active = index === highlight;
            return (
              <button
                key={service.id}
                type="button"
                role="option"
                aria-selected={selected}
                data-active={active}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors duration-100",
                  "hover:bg-accent hover:text-accent-foreground",
                  active && "bg-accent text-accent-foreground",
                  selected && "font-medium"
                )}
                onMouseEnter={() => setHighlight(index)}
                onClick={() => selectService(service.name)}
              >
                <CheckIcon
                  className={cn("size-3.5 shrink-0", selected ? "opacity-100" : "opacity-0")}
                />
                <span className="truncate">{service.name}</span>
              </button>
            );
          })}

          {filtered.length === 0 && !canAddNew && (
            <p className="px-2 py-3 text-sm text-muted-foreground">No matching services.</p>
          )}

          {canAddNew && (
            <button
              type="button"
              role="option"
              data-active={highlight === filtered.length}
              className={cn(
                "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-primary transition-colors duration-100",
                "hover:bg-accent",
                highlight === filtered.length && "bg-accent"
              )}
              onMouseEnter={() => setHighlight(filtered.length)}
              onClick={addNewService}
              disabled={addMutation.isPending}
            >
              <Plus className="size-3.5 shrink-0" />
              <span className="truncate">
                {addMutation.isPending ? "Adding…" : `Add “${query.trim()}”`}
              </span>
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
