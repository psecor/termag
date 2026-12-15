// The inbox arriving live: a `notification` frame from the status socket
// (ProjectContext) says this person's inbox changed, and names nothing else; the inbox reads itself again. The socket
// reopening may have missed some, so it counts as one too.

type Listener = () => void;
const listeners = new Set<Listener>();

export const notificationEvents = {
  publish(): void {
    for (const fn of listeners) fn();
  },
  subscribe(fn: Listener): () => void {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  },
  notifyReconnect(): void {
    for (const fn of listeners) fn();
  },
};
