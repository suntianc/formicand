#pragma once

#include <d3d11.h>
#include <wincodec.h>
#include <windows.ui.composition.interop.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.UI.Composition.h>
#include <vector>

namespace ant {
using namespace winrt;
using namespace Windows::UI::Composition;
namespace interop = ABI::Windows::UI::Composition;
constexpr unsigned frameCount = 24;

// Upload the bundled alpha mask once. WARP is used only for this upload;
// Windows Composition scales, tints and plays the strip for every instance.
inline CompositionDrawingSurface load(const Compositor& compositor, const std::wstring& file) {
  const auto wic = create_instance<IWICImagingFactory>(CLSID_WICImagingFactory);
  com_ptr<IWICBitmapDecoder> decoder;
  check_hresult(wic->CreateDecoderFromFilename(file.c_str(), nullptr, GENERIC_READ,
      WICDecodeMetadataCacheOnDemand, decoder.put()));
  com_ptr<IWICBitmapFrameDecode> frame;
  check_hresult(decoder->GetFrame(0, frame.put()));
  UINT width, height;
  check_hresult(frame->GetSize(&width, &height));
  if (!height || height > 256 || width != frameCount * height) throw hresult_invalid_argument();
  com_ptr<IWICFormatConverter> converter;
  check_hresult(wic->CreateFormatConverter(converter.put()));
  check_hresult(converter->Initialize(frame.get(), GUID_WICPixelFormat32bppPBGRA,
      WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom));
  std::vector<BYTE> pixels(width * height * 4);
  check_hresult(converter->CopyPixels(nullptr, width * 4, static_cast<UINT>(pixels.size()), pixels.data()));

  com_ptr<ID3D11Device> device;
  com_ptr<ID3D11DeviceContext> context;
  check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
      nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, context.put()));
  CompositionGraphicsDevice graphics{nullptr};
  check_hresult(compositor.as<interop::ICompositorInterop>()->CreateGraphicsDevice(device.get(),
      reinterpret_cast<interop::ICompositionGraphicsDevice**>(put_abi(graphics))));
  using namespace Windows::Graphics::DirectX;
  auto surface = graphics.CreateDrawingSurface({float(width), float(height)},
      DirectXPixelFormat::B8G8R8A8UIntNormalized, DirectXAlphaMode::Premultiplied);
  auto drawing = surface.as<interop::ICompositionDrawingSurfaceInterop>();
  com_ptr<ID3D11Texture2D> texture;
  POINT origin{};
  check_hresult(drawing->BeginDraw(nullptr, __uuidof(ID3D11Texture2D), texture.put_void(), &origin));
  UINT x = static_cast<UINT>(origin.x), y = static_cast<UINT>(origin.y);
  D3D11_BOX area{x, y, 0, x + width, y + height, 1};
  context->UpdateSubresource(texture.get(), 0, &area, pixels.data(), width * 4, 0);
  check_hresult(drawing->EndDraw());
  return surface;
}

inline Visual draw(const Compositor& compositor, const CompositionDrawingSurface& atlas,
                   float size, Windows::UI::Color color, double duration, float phase) {
  auto frame = compositor.CreateContainerVisual();
  frame.Size({size, size});
  frame.Clip(compositor.CreateInsetClip());
  auto image = compositor.CreateSurfaceBrush(atlas);
  image.Stretch(CompositionStretch::Fill);
  auto mask = compositor.CreateMaskBrush();
  mask.Mask(image);
  mask.Source(compositor.CreateColorBrush(color));
  auto strip = compositor.CreateSpriteVisual();
  strip.Size({frameCount * size, size});
  strip.Brush(mask);
  frame.Children().InsertAtTop(strip);

  auto hold = compositor.CreateStepEasingFunction(1);
  hold.IsFinalStepSingleFrame(true);
  auto frames = compositor.CreateScalarKeyFrameAnimation();
  for (unsigned i = 0; i <= frameCount; ++i)
    frames.InsertKeyFrame(float(i) / frameCount, -size * (i % frameCount), hold);
  frames.Duration(Windows::Foundation::TimeSpan(std::llround(duration * 10000000)));
  frames.IterationBehavior(AnimationIterationBehavior::Forever);
  strip.StartAnimation(L"Offset.X", frames);
  auto controller = strip.TryGetAnimationController(L"Offset.X");
  if (!controller) throw hresult_error(E_UNEXPECTED);
  controller.Progress(phase);
  return frame;
}
} // namespace ant
