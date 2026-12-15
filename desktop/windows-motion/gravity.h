#pragma once
#include "gravity-paths.h"

#include <d3d11.h>
#include <iterator>
#include <wincodec.h>
#include <windows.ui.composition.interop.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.UI.Composition.h>
#include <vector>

namespace gravity {
using namespace winrt;
using namespace Windows::UI::Composition;
namespace interop = ABI::Windows::UI::Composition;
// Upload four 16px tiles once (ink, pearl, orange and dark-theme ink).
// WARP is used only for the upload, never for animation.
inline CompositionDrawingSurface load(const Compositor& compositor, const std::wstring& file) {
  const auto wic = create_instance<IWICImagingFactory>(CLSID_WICImagingFactory);
  com_ptr<IWICBitmapDecoder> decoder;
  check_hresult(wic->CreateDecoderFromFilename(file.c_str(), nullptr, GENERIC_READ,
      WICDecodeMetadataCacheOnDemand, decoder.put()));
  com_ptr<IWICBitmapFrameDecode> frame;
  check_hresult(decoder->GetFrame(0, frame.put()));
  UINT width, height;
  check_hresult(frame->GetSize(&width, &height));
  if (height != 16 || width != 64) throw hresult_invalid_argument();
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
                   float size, const hstring& variant, bool dark, double duration, float phase) {
  const auto& path = variant == L"skip" ? skip : variant == L"chase" ? chase : skim;
  const float unit = size / 14, side = unit * 8;
  auto group = compositor.CreateContainerVisual();
  group.Size({size, size});
  auto image = compositor.CreateSurfaceBrush(atlas);
  image.Stretch(CompositionStretch::Fill);
  auto linear = compositor.CreateLinearEasingFunction();

  for (int index : {1, 0, 2}) {
    auto ball = compositor.CreateContainerVisual();
    ball.Size({side, side});
    ball.CenterPoint({side / 2, side / 2, 0});
    ball.Clip(compositor.CreateInsetClip());
    auto tile = compositor.CreateSpriteVisual();
    tile.Brush(image);
    tile.Size({side * 4, side});
    tile.Offset({-side * (index == 0 && dark ? 3 : index), 0, 0});
    ball.Children().InsertAtTop(tile);
    group.Children().InsertAtTop(ball);

    auto positions = compositor.CreateVector3KeyFrameAnimation();
    auto scales = compositor.CreateVector3KeyFrameAnimation();
    const auto& points = path[index];
    for (size_t i = 0; i < std::size(points); ++i) {
      float t = float(i) / float(std::size(points) - 1);
      const auto& p = points[i];
      positions.InsertKeyFrame(t, {(p.x / 1000.f - 4) * unit, (p.y / 1000.f - 4) * unit, 0}, linear);
      scales.InsertKeyFrame(t, {p.width / 8000.f, p.height / 8000.f, 1}, linear);
    }
    auto start = [&](const hstring& key, const KeyFrameAnimation& animation) {
      animation.Duration(Windows::Foundation::TimeSpan(std::llround(duration * 10000000)));
      animation.IterationBehavior(AnimationIterationBehavior::Forever);
      ball.StartAnimation(key, animation);
      auto controller = ball.TryGetAnimationController(key);
      if (!controller) throw hresult_error(E_UNEXPECTED);
      controller.Progress(phase);
    };
    start(L"Offset", positions);
    start(L"Scale", scales);
  }
  return group;
}
} // namespace gravity
