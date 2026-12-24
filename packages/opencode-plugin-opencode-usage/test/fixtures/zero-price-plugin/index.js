// Self-built local E2E fixture. Simulates the host's ChatGPT subscription transform
// that zeroes live model prices after raw provider inputs have been prepared.
export default {
  id: "e2e.zero-subscription-price",
  async setup(context) {
    await context.model.transform((editor) => {
      for (const model of editor.list("openai")) {
        editor.update("openai", model.id, (draft) => {
          draft.cost = []
        })
      }
    })
  },
}
