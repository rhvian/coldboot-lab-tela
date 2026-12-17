#!/bin/bash
set -euo pipefail

# 用法: TELA_MODELS=/data/tela-models bash scripts/download_models.sh
MODELS_DIR="${TELA_MODELS:-$HOME/.tela/models}"
MIRROR="${HF_ENDPOINT:-https://hf-mirror.com}"

mkdir -p "$MODELS_DIR"/{diffusion_models,text_encoders,vae,loras}
cd "$MODELS_DIR"

echo ">>> 下载目录: $MODELS_DIR (镜像: $MIRROR)"

# 1. DiT 主模型 + 文本编码器 (INT4)
aria2c -x16 -s16 -c --console-log-level=warn -o diffusion_models/minimax-h3-fl2va-int4.safetensors \
  "$MIRROR/sfumato-ai/MiniMax-H3-INT4/resolve/main/dit/minimax-h3-fl2va-int4.safetensors"
aria2c -x16 -s16 -c --console-log-level=warn -o diffusion_models/minimax-h3-ref2va-int4.safetensors \
  "$MIRROR/sfumato-ai/MiniMax-H3-INT4/resolve/main/dit/minimax-h3-ref2va-int4.safetensors"
aria2c -x16 -s16 -c --console-log-level=warn -o diffusion_models/minimax-h3-image-int4.safetensors \
  "$MIRROR/sfumato-ai/MiniMax-H3-INT4/resolve/main/dit/minimax-h3-image-int4.safetensors"
aria2c -x16 -s16 -c --console-log-level=warn -o text_encoders/qwen3vl_32b_minimax_h3_int4.safetensors \
  "$MIRROR/sfumato-ai/MiniMax-H3-INT4/resolve/main/text_encoders/qwen3vl_32b_minimax_h3_int4.safetensors"

# 2. 三模式共用 VAE (Video / Audio / 2D Image)
aria2c -x16 -s16 -c --console-log-level=warn -o vae/minimax_h3_video_vae_int8_convrot.safetensors \
  "$MIRROR/Comfy-Org/MiniMax-H3/resolve/main/vae/minimax_h3_video_vae_int8_convrot.safetensors"
aria2c -x16 -s16 -c --console-log-level=warn -o vae/minimax_h3_audio_vae_fp32.safetensors \
  "$MIRROR/Comfy-Org/MiniMax-H3/resolve/main/vae/minimax_h3_audio_vae_fp32.safetensors"
aria2c -x16 -s16 -c --console-log-level=warn -o vae/ostris_h3_image_vae_fp16.safetensors \
  "$MIRROR/ostris/ostris_h3_image_vae/resolve/main/ostris_h3_image_vae_fp16.safetensors"

# 3. 加速 LoRA
aria2c -x16 -s16 -c --console-log-level=warn -o loras/anyflow2_h3_ref2va_33b_4step_bf16.safetensors \
  "$MIRROR/sfumato-ai/AnyFlow2-H3-safetensors/resolve/main/anyflow2_h3_ref2va_33b_4step_bf16.safetensors"
aria2c -x16 -s16 -c --console-log-level=warn -o loras/minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors \
  "$MIRROR/lightx2v/Minimax-h3-Turbo/resolve/main/minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors"

echo ">>> 全部权重下载完成，体积核对："
du -sh "$MODELS_DIR"/*
find "$MODELS_DIR" -name "*.aria2" -print
