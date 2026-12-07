import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function timeAgo(seconds: number): string {
  const difference = Date.now() / 1000 - seconds;
  if (difference < 60) return "just now";
  if (difference < 3600) return `${Math.floor(difference / 60)} min ago`;
  if (difference < 86400) return `${Math.floor(difference / 3600)} h ago`;
  if (difference < 86400 * 30) return `${Math.floor(difference / 86400)} d ago`;
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/**
 * Truncate a string (typically an address or hash) to show first and last characters
 * @param value - String to truncate
 * @param prefixLength - Number of characters to show at the start (default: 8)
 * @param suffixLength - Number of characters to show at the end (default: 4)
 * @returns Truncated string with ellipsis, or original if already short
 */
export function truncateAddress(value: string, prefixLength = 8, suffixLength = 4): string {
  if (!value) return "";
  const totalShown = prefixLength + suffixLength;
  if (value.length <= totalShown) return value;
  return `${value.slice(0, prefixLength)}…${value.slice(-suffixLength)}`;
}

