import { createSignal, Show } from "solid-js";
import { Plugin } from "@opencode/plugin/tui";
import cachebell from "./tui.js";

export default Plugin.define({
  id: cachebell.id,
  setup(ctx) {
    const [activeKeepwarm, setActiveKeepwarm] = createSignal(new Map<string, number>());
    const removeSidebar = ctx.ui.slot({
      prepend: "sidebar.content",
      render: (props) => {
        const timeLeft = () => {
          const remaining = activeKeepwarm().get(props.sessionID);
          if (remaining === undefined) return "";
          const minutes = Math.ceil(remaining / 60_000);
          if (minutes < 60) return `${minutes}m`;
          const hours = Math.floor(minutes / 60);
          return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
        };
        return (
          <Show when={timeLeft()}>
            {(time) => <text fg={ctx.theme.text.base}>Keepwarm · {time()} left</text>}
          </Show>
        );
      },
    });
    const stopPolling = cachebell.setup(ctx, setActiveKeepwarm);
    return () => {
      stopPolling();
      removeSidebar();
    };
  },
});
