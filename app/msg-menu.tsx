// The items under "Read aloud" in a message's menu. `readOnly`: a subagent's transcript, whose turns are not
// the person's: no reference (the quote tool reads only what was typed in a chat), no edit, no delete.
import React from "react";

type Props = {
  readOnly: boolean; link?: string; code?: string;
  onLink: () => void; onOpenLink: () => void; onCode: () => void; onText: () => void;
  onReference?: () => void; onEdit?: () => void; onDelete?: () => void;
};
export function MsgMenuItems({ readOnly, link, code, onLink, onOpenLink, onCode, onText, onReference, onEdit, onDelete }: Props) {
  return (
    <>
      {link && <button onClick={onLink}>Copy link</button>}
      {link && <button onClick={onOpenLink}>Open link</button>}
      {code !== undefined && <button onClick={onCode}>Copy code</button>}
      <button onClick={onText}>Copy text</button>
      {!readOnly && onReference && <button onClick={onReference}>Copy reference</button>}
      {!readOnly && onEdit && <button onClick={onEdit}>Edit &amp; rerun</button>}
      {!readOnly && onDelete && <button className="ctx-danger" onClick={onDelete}>Delete from here</button>}
    </>
  );
}
