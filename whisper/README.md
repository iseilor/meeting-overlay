# Local Whisper runtime

Бинарники, CUDA-библиотеки и модели не хранятся в Git.

Разместите здесь:

- `bin/` с `whisper-server.exe` из релиза [whisper.cpp](https://github.com/ggml-org/whisper.cpp/releases);
- `models/` с моделью GGML, например `ggml-large-v3-turbo-q5_0.bin` из [ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp).

После запуска приложение само найдёт `whisper-server.exe` и первую модель `.bin`.
