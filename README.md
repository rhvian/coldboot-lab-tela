# 冷启动实验室 EP.02 · tela + MiniMax-H3 INT4 全流程复现与 Web 面板

> 本仓库为 B站 / YouTube 频道 **「冷启动实验室 / ColdBoot Lab」** EP.02 配套开源资料：包含完整可复现部署命令、56GB INT4 模型目录清单、三大推理命令，以及自搭建的 **Tela Studio Web** 轻量可视化面板源码（反代 `tela serve :8765`）。

---

## 1. 硬件门槛（基于 RTX 5090 32GB 实测）

- **显存（VRAM）**：`24GB` 起步（RTX 5090 实测峰值 `14.9–17.6 GiB`；RTX 4090 24GB 理论可常驻）
- **系统内存（RAM）**：`48GB` 以上（`14.7GB` Qwen3-VL 文本编码器锁页驻留系统内存）
- **硬盘空间**：`100GB` 以上（INT4 三模式全套约 `56GB`）

---

## 2. 引擎安装与环境体检

- 裸机推理引擎：`https://github.com/sfumato-ai/tela`
- 国内加速镜像：`https://hf-mirror.com`

```bash
chmod +x tela && mv tela /usr/local/bin/tela
tela doctor
```
确认 `gpu`、`CUDA`、`ffmpeg / ffprobe` 全部正常即可继续。

---

## 3. 模型目录树（`TELA_MODELS`）

```bash
export TELA_MODELS=/data/tela-models
mkdir -p $TELA_MODELS/{diffusion_models,text_encoders,vae,loras}
```

按以下四级子目录存放权重（合计约 `56GB`）：
```text
$TELA_MODELS/
├── diffusion_models/
│   ├── minimax-h3-fl2va-int4.safetensors     # 11.8 GB（首尾帧）
│   ├── minimax-h3-ref2va-int4.safetensors    # 11.8 GB（参考生视频）
│   └── minimax-h3-image-int4.safetensors     # 11.8 GB（生图）
├── text_encoders/
│   └── qwen3vl_32b_minimax_h3_int4.safetensors  # 14.7 GB（三模式共用）
├── vae/
│   ├── minimax_h3_video_vae_int8_convrot.safetensors  # 2.7 GB
│   ├── ostris_h3_image_vae_fp16.safetensors           # 1.1 GB
│   └── minimax_h3_audio_vae_fp32.safetensors          # 578 MB
└── loras/
    ├── anyflow2_h3_ref2va_33b_4step_bf16.safetensors              # 2.6 GB（Ref2VA 必挂）
    └── minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors # 1.9 GB（FL2VA 不建议挂）
```

---

## 4. 三条核心出片命令

### ① Image 生图（1.8s，自动调用 2D 图像 VAE）
```bash
tela render --checkpoint minimax-h3-image-int4.safetensors \
  --size 1280x704 --prompt "你的提示词" -o out.png
```

### ② FL2VA 首尾帧过渡（27.3s，不挂 LoRA 默认 6 步）
```bash
tela render --checkpoint minimax-h3-fl2va-int4.safetensors \
  --first-frame a.png --last-frame b.png \
  --size 1280x704 --frames 81 --steps 6 --prompt "你的提示词" -o fl2va.mp4
```

### ③ Ref2VA 参考生视频 + 原生音轨（19.7s，必须走 `:1.0:branch` 分支模式）
```bash
tela render --checkpoint minimax-h3-ref2va-int4.safetensors \
  --lora anyflow2_h3_ref2va_33b_4step_bf16.safetensors:1.0:branch \
  --ref ref.png --size 1280x704 --frames 81 --steps 4 \
  --audio generate --prompt "你的提示词" -o ref2va.mp4
```

---

## 5. 启动常驻服务与自搭 Web 面板 (`tela_web/`)

```bash
pip install -r tela_web/requirements.txt
export TELA_MODELS=/data/tela-models
python tela_web/server.py
```
默认监听 `0.0.0.0:6006`，并在后端自动拉起/反代 `tela serve (127.0.0.1:8765)`，支持：
- **Ref2VA 参考生视频**：多参考图上传、原生音轨开关、AnyFlow2 四步预设
- **FL2VA 首尾帧过渡**：首帧/尾帧拖拽、6 步裸跑最优预设
- **H3-Image 生图与重绘**：内置 Canvas 涂鸦重绘蒙版 (`inpaint_mask`)
- **Gallery & Engine 管理**：在线查看 `tela doctor`、实时显存条、一键释放显存与日志查看

---

## 6. 必避的两大硬坑与量化选型
1. **输出宽高必须被 `32` 整除**：`720x1280` 会直接被引擎拒绝；竖屏请用 `736x1312`，横屏用 `1280x704`。
2. **FL2VA 别挂 8 步 Turbo LoRA**：INT4 下 LoRA 只能走 `branch` 分支模式，6 步裸跑耗时 `27.3s`，挂上 8 步 Turbo 反而慢到 `38.2s`。
3. **日常直接用 INT4**：INT8 单 DiT `21GB` + 编码器 `27GB` 接近 `50GB`，`32GB` 显卡装不下全量常驻；仅在使用 ControlNet 时按引擎要求切到 INT8。
