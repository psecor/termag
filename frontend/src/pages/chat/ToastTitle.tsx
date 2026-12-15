// A sidebar toast's title: the lead in LaunchPad's bold ("Archived"), then the session's name in the normal weight on
// the same line, cut with an ellipsis when it's long, the whole name in a tooltip (title). See .sb-toast-name in
// sessionCard.css. LaunchPad's Toast title takes any node, so this is its own title slot with a name in it.
import type { ReactNode } from 'react';
import type { ToastTitleContent } from '../../chat/cardActions';

export function toastNode(title: ToastTitleContent): ReactNode {
  if (typeof title === 'string') return title;
  const { lead, name, tail } = title;
  return (
    <span className="sb-toast-line">
      <span className="sb-toast-lead">{lead}</span>
      {/* Real spaces between the parts (the flex gap draws the visible one), so the line reads as a sentence to text and to a screen reader. */}
      {name && <>{' '}<span className="sb-toast-name" title={name}>{name}</span></>}
      {tail && <>{' '}<span className="sb-toast-lead">{tail}</span></>}
    </span>
  );
}
