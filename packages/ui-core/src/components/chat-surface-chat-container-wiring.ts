import { ChatPresenter, PaneChatOwnerHost } from "./ChatContainer";
import type { ChatSurfacePresenterComponents } from "./chat-surface-presenter-seam";

/**
 * PRESENTER WIRING (#358 Rev 1 / #370, post-#377).
 *
 * The concrete ChatContainer wiring for the chat-surface host's presenter
 * seam. `InvestigationChatHostProvider` consumes the presenter layer ONLY
 * through `ChatSurfacePresenterComponents`; this module supplies the real
 * implementation. The typed assignment below is the drift guard: the seam's
 * mirrored `ChatOwnerHistory`/`PaneOwnerHandle` shapes must stay assignable
 * from #377's real exports, so a change on either side fails this file's
 * typecheck instead of silently diverging at the cutover.
 *
 * Dead-but-tested until #373 mounts the host; nothing on main imports this
 * file yet.
 */
export const chatContainerPresenter: ChatSurfacePresenterComponents = {
  Presenter: ChatPresenter,
  OwnerHost: PaneChatOwnerHost,
};
