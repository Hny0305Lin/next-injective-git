type VerificationEventType = "started" | "completed" | "cached";
type VerificationListener = (event: { type: VerificationEventType }) => void;
const verificationListeners = new Set<VerificationListener>();

export function onVerificationEvent(listener: VerificationListener): () => void {
  verificationListeners.add(listener);
  return () => verificationListeners.delete(listener);
}

export function notifyVerificationEvent(type: VerificationEventType): void {
  verificationListeners.forEach((listener) => listener({ type }));
}
