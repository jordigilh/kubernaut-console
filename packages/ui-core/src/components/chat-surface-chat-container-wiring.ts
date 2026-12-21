import { ChatPresenter, PaneChatOwnerHost } from "./ChatContainer";
import type { ChatSurfacePresenterComponents } from "./chat-surface-presenter-seam";

/**
 * PRESENTER WIRING (#358 Rev 1 / #370, post-#377).
 *
 * The concrete ChatContainer wiring for the chat-surface host's presenter
 * seam. `InvestigationChatHostProvider` consumes the presenter layer ONLY
 * through `ChatSurfacePresenterComponents`; this module supplies the real
 * implementation. `ChatOwnerHistory`/`PaneOwnerHandle` are re-exported BY
 * IDENTITY from ChatContainer (one declaration), so there is no structural
 * drift to guard; the typed assignment below still pins the COMPONENT
 * surface (`Presenter`/`OwnerHost` props), failing this file's typecheck if
 * either side changes shape.
 *
 * Not exported from the package barrel yet: the barrel has no consumer of
 * the host seam until #373 lands the provider/seat/types together. Keep
 * the import path relative until then; nothing else imports this file.
 */
export const chatContainerPresenter: ChatSurfacePresenterComponents = {
  Presenter: ChatPresenter,
  OwnerHost: PaneChatOwnerHost,
};
