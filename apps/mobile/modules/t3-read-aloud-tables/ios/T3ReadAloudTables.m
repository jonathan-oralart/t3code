#import "T3ReadAloudTables.h"
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

// The library's own types, read by key. T3InstallReadAloudTables checks that every key exists.
@protocol T3TextHighlight <NSObject>
@property (nonatomic, readonly) NSRange range;
@property (nonatomic, readonly) UIColor *color;
@property (nonatomic, readonly) CGFloat borderRadius;
@property (nonatomic, readonly) CGFloat padding;
@end

@protocol T3MarkdownHost <NSObject>
- (void)emitTextPress:(NSInteger)index text:(NSString *)text;
@end

@protocol T3TableGrid <NSObject>
- (id)itemAtPoint:(CGPoint)point;
- (BOOL)hasHiddenSpoilerAtPoint:(CGPoint)point;
@end

static Class tableClass;
static Class hostClass;
static CGRect (*originalHostRect)(id, SEL, id<T3TextHighlight>, UIView *, UIView *);
static void (*originalApply)(id, SEL, NSArray<id<T3TextHighlight>> *, UIView *);
static void (*originalSetNeedsDisplay)(id, SEL);
static void (*originalHandleTap)(id, SEL, UITapGestureRecognizer *);
static BOOL (*originalHasPressableItem)(id, SEL, CGPoint, BOOL);

/// Where `range` of `linked`, a cell's text with its links as `[label](url)`, is in the same text with
/// only their labels. A link's marks and address stand for its label. `sources` gets the place in
/// `linked` of each character of `plain`, or nothing when the two do not match.
static NSRange T3PlainRange(NSString *linked, NSString *plain, NSRange range, NSMutableArray<NSNumber *> *sources)
{
  static NSRegularExpression *links;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    links = [NSRegularExpression
        regularExpressionWithPattern:
            @"\\[((?:\\\\.|[^\\\\\\[\\]])*)\\]\\((?:<(?:\\\\.|[^\\\\<>])*>|(?:\\\\.|[^\\\\()])*)\\)"
                             options:0
                               error:nil];
  });
  NSMutableString *labels = [NSMutableString string];
  __block NSUInteger start = NSNotFound;
  __block NSUInteger end = 0;
  void (^append)(NSRange, NSRange) = ^(NSRange source, NSRange whole) {
    BOOL link = !NSEqualRanges(source, whole);
    NSUInteger before = labels.length;
    BOOL covered = NO;
    for (NSUInteger at = source.location; at < NSMaxRange(source); at++) {
      if (link && [linked characterAtIndex:at] == '\\' && at + 1 < NSMaxRange(source)) {
        at++;
      }
      if (NSLocationInRange(at, range)) {
        covered = YES;
        start = MIN(start, labels.length);
        end = MAX(end, labels.length + 1);
      }
      [labels appendString:[linked substringWithRange:NSMakeRange(at, 1)]];
      [sources addObject:@(at)];
    }
    if (link && !covered && NSIntersectionRange(whole, range).length > 0) {
      start = MIN(start, before);
      end = MAX(end, labels.length);
    }
  };
  NSUInteger at = 0;
  for (NSTextCheckingResult *link in [links matchesInString:linked options:0 range:NSMakeRange(0, linked.length)]) {
    NSRange between = NSMakeRange(at, link.range.location - at);
    append(between, between);
    append([link rangeAtIndex:1], link.range);
    at = NSMaxRange(link.range);
  }
  NSRange rest = NSMakeRange(at, linked.length - at);
  append(rest, rest);
  if (![labels isEqualToString:plain]) {
    [sources removeAllObjects];
    return NSMakeRange(0, plain.length);
  }
  if (start == NSNotFound) {
    return NSMakeRange(0, plain.length);
  }
  return NSMakeRange(start, end - start);
}

/// Where `range` of a cell's plain text is in the text the cell draws, which has a placeholder for
/// each link pill, icon, image and formula, and breaks the plain text leaves out.
static NSRange T3DrawnRange(NSString *plain, NSAttributedString *text, NSRange range)
{
  NSString *drawn = text.string;
  if ([plain isEqualToString:drawn]) {
    return range;
  }
  static NSRegularExpression *gaps;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    gaps = [NSRegularExpression regularExpressionWithPattern:@"\\uFFFC\\u2060?|[\\n\\u2028]" options:0 error:nil];
  });
  NSArray<NSTextCheckingResult *> *matches = [gaps matchesInString:drawn options:0 range:NSMakeRange(0, drawn.length)];
  __block NSUInteger start = NSNotFound;
  __block NSUInteger end = 0;
  void (^cover)(NSRange) = ^(NSRange part) {
    start = MIN(start, part.location);
    end = MAX(end, NSMaxRange(part));
  };
  NSUInteger plainAt = 0;
  NSUInteger drawnAt = 0;
  for (NSUInteger index = 0; index <= matches.count; index++) {
    BOOL last = index == matches.count;
    NSRange gap = last ? NSMakeRange(drawn.length, 0) : matches[index].range;
    NSString *part = [drawn substringWithRange:NSMakeRange(drawnAt, gap.location - drawnAt)];
    // A pill keeps its link's text and a formula its TeX, so the text after it is looked for past that.
    NSUInteger found = plainAt;
    if (index > 0) {
      NSDictionary *attributes = [text attributesAtIndex:matches[index - 1].range.location effectiveRange:NULL];
      id attachment = attributes[NSAttachmentAttributeName];
      SEL original = NSSelectorFromString(@"originalText");
      NSString *label = [attachment respondsToSelector:original] ? [[attachment valueForKey:@"originalText"] string]
                                                                  : attributes[@"mathLatex"];
      if (label.length > 0 && [[plain substringFromIndex:plainAt] hasPrefix:label]) {
        found += label.length;
      }
    }
    if (part.length > 0) {
      NSRange match = [plain rangeOfString:part
                                   options:last ? NSLiteralSearch | NSBackwardsSearch : NSLiteralSearch
                                     range:NSMakeRange(found, plain.length - found)];
      if (match.location == NSNotFound) {
        return NSMakeRange(0, drawn.length);
      }
      found = match.location;
    } else if (last) {
      found = plain.length;
    }
    if (index > 0 && NSIntersectionRange(range, NSMakeRange(plainAt, found - plainAt)).length > 0) {
      cover(matches[index - 1].range);
    }
    NSRange shared = NSIntersectionRange(range, NSMakeRange(found, part.length));
    if (shared.length > 0) {
      cover(NSMakeRange(drawnAt + shared.location - found, shared.length));
    }
    plainAt = found + part.length;
    drawnAt = NSMaxRange(gap);
  }
  return start == NSNotFound ? NSMakeRange(0, 0) : NSMakeRange(start, end - start);
}

/// Where text sits across its cell, as the grid places it while a column's width moves.
static CGFloat T3TextAnchor(NSAttributedString *text)
{
  NSParagraphStyle *style = [text attribute:NSParagraphStyleAttributeName atIndex:0 effectiveRange:NULL];
  switch (style.alignment) {
    case NSTextAlignmentCenter:
      return 0.5;
    case NSTextAlignmentRight:
      return 1;
    case NSTextAlignmentLeft:
      return 0;
    default:
      return style.baseWritingDirection == NSWritingDirectionRightToLeft ? 1 : 0;
  }
}

/// `text` laid out as the grid draws it. The storage owns its layout manager and container.
static NSTextStorage *T3LaidOut(NSAttributedString *text, CGFloat width)
{
  NSTextStorage *storage = [[NSTextStorage alloc] initWithAttributedString:text];
  NSLayoutManager *layout = [[NSLayoutManager alloc] init];
  NSTextContainer *container = [[NSTextContainer alloc] initWithSize:CGSizeMake(width, CGFLOAT_MAX)];
  container.lineFragmentPadding = 0;
  [layout addTextContainer:container];
  [storage addLayoutManager:layout];
  [layout ensureLayoutForTextContainer:container];
  return storage;
}

/// The character of a cell's plain text, or of `linked` when it has one, drawn at or next after
/// `drawnIndex` of `text`.
static NSUInteger T3PlainIndex(NSString *plain, NSString *linked, NSAttributedString *text, NSUInteger drawnIndex)
{
  // The first character whose lead-in reaches past the one drawn there.
  NSUInteger index = 0;
  NSUInteger end = plain.length;
  while (index < end) {
    NSUInteger middle = (index + end) / 2;
    if (NSMaxRange(T3DrawnRange(plain, text, NSMakeRange(0, middle + 1))) > drawnIndex) {
      end = middle;
    } else {
      index = middle + 1;
    }
  }
  if (linked == nil) {
    return index;
  }
  NSMutableArray<NSNumber *> *sources = [NSMutableArray arrayWithCapacity:plain.length];
  T3PlainRange(linked, plain, NSMakeRange(0, 0), sources);
  return index < sources.count ? sources[index].unsignedIntegerValue : 0;
}

/// The box of each line `range` covers when `text` is drawn in `rect`.
static NSArray<NSValue *> *T3LineBoxes(NSAttributedString *text, NSRange range, CGRect rect)
{
  NSTextStorage *storage = T3LaidOut(text, rect.size.width);
  NSLayoutManager *layout = storage.layoutManagers.firstObject;
  NSTextContainer *container = layout.textContainers.firstObject;
  NSRange glyphs = [layout glyphRangeForCharacterRange:range actualCharacterRange:NULL];
  NSMutableArray<NSValue *> *boxes = [NSMutableArray array];
  [layout enumerateLineFragmentsForGlyphRange:glyphs
                                   usingBlock:^(CGRect line, CGRect used, NSTextContainer *lineContainer,
                                                NSRange lineGlyphs, BOOL *stop) {
                                     NSRange part = NSIntersectionRange(lineGlyphs, glyphs);
                                     if (part.length == 0) {
                                       return;
                                     }
                                     CGRect bounds = [layout boundingRectForGlyphRange:part inTextContainer:container];
                                     bounds = CGRectIntersection(bounds, used);
                                     // One box per visual run, so mixed-direction text tints only its own glyphs.
                                     [layout enumerateEnclosingRectsForGlyphRange:part
                                                         withinSelectedGlyphRange:NSMakeRange(NSNotFound, 0)
                                                                  inTextContainer:container
                                                                       usingBlock:^(CGRect run, BOOL *stopRuns) {
                                                                         CGRect box = CGRectIntersection(run, bounds);
                                                                         if (!CGRectIsEmpty(box)) {
                                                                           [boxes addObject:@(CGRectOffset(
                                                                                                box, rect.origin.x,
                                                                                                rect.origin.y))];
                                                                         }
                                                                       }];
                                   }];
  return boxes;
}

/// The part of a highlight in one cell, in grid coordinates.
@interface T3TableHighlightCell : NSObject
@property (nonatomic) id<T3TextHighlight> highlight;
@property (nonatomic) NSAttributedString *text;
@property (nonatomic) CGRect cellRect;
@property (nonatomic) CGRect textRect;
@property (nonatomic) NSArray<NSValue *> *boxes;
@end

@implementation T3TableHighlightCell

- (CGRect)bounds
{
  CGRect bounds = CGRectNull;
  for (NSValue *box in self.boxes) {
    bounds = CGRectUnion(bounds, box.CGRectValue);
  }
  return bounds;
}

@end

/// Paints the highlights over the grid, then their text again on top, so the tint is behind it.
/// The grid draws in one pass, and redrawing a large table for every spoken word would be slow.
@interface T3TableHighlightView : UIView
@property (nonatomic) NSArray<T3TableHighlightCell *> *cells;
@end

@implementation T3TableHighlightView

- (void)drawRect:(CGRect)dirtyRect
{
  CGContextRef context = UIGraphicsGetCurrentContext();
  CGContextTranslateCTM(context, -self.frame.origin.x, -self.frame.origin.y);
  UIBezierPath *tinted = [UIBezierPath bezierPath];
  for (T3TableHighlightCell *cell in self.cells) {
    CGContextSaveGState(context);
    CGContextClipToRect(context, cell.cellRect);
    [cell.highlight.color setFill];
    for (NSValue *value in cell.boxes) {
      CGRect box = value.CGRectValue;
      CGFloat radius = MIN(cell.highlight.borderRadius, MIN(box.size.width, box.size.height) / 2);
      UIBezierPath *path = [UIBezierPath bezierPathWithRoundedRect:box cornerRadius:radius];
      [path fill];
      [tinted appendPath:path];
    }
    CGContextRestoreGState(context);
  }
  [tinted addClip];
  NSMutableSet<NSValue *> *drawn = [NSMutableSet set];
  for (T3TableHighlightCell *cell in self.cells) {
    NSValue *place = @(cell.cellRect);
    if ([drawn containsObject:place]) {
      continue;
    }
    [drawn addObject:place];
    CGContextSaveGState(context);
    CGContextClipToRect(context, cell.cellRect);
    [cell.text drawWithRect:cell.textRect
                    options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading
                    context:nil];
    CGContextRestoreGState(context);
  }
}

@end

/// What one table highlights. Owned by its grid, which outlives each render of the table.
@interface T3TableHighlighter : NSObject
@property (nonatomic, weak) UIView *table;
@property (nonatomic, weak) UIView *grid;
@property (nonatomic, copy) NSArray<id<T3TextHighlight>> *highlights;
@end

@implementation T3TableHighlighter {
  T3TableHighlightView *_view;
  BOOL _watchesPan;
  // The reader moved the table, so it stays where they put it until its reading ends.
  BOOL _moved;
}

+ (instancetype)highlighterForTable:(UIView *)table create:(BOOL)create
{
  UIView *grid = [table valueForKey:@"_gridContainer"];
  T3TableHighlighter *highlighter = objc_getAssociatedObject(grid, @selector(highlighterForTable:create:));
  if (highlighter == nil && create && grid != nil) {
    highlighter = [[T3TableHighlighter alloc] init];
    highlighter.table = table;
    highlighter.grid = grid;
    objc_setAssociatedObject(grid, @selector(highlighterForTable:create:), highlighter,
                             OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
  return highlighter;
}

+ (instancetype)highlighterForGrid:(UIView *)grid
{
  return objc_getAssociatedObject(grid, @selector(highlighterForTable:create:));
}

- (NSArray<T3TableHighlightCell *> *)cellsForHighlight:(id<T3TextHighlight>)highlight
{
  UIView *table = self.table;
  UIView *grid = self.grid;
  if (table == nil || grid == nil) {
    return @[];
  }
  NSArray<NSArray *> *rows = [table valueForKey:@"_rows"];
  NSArray *drawnRows = [grid valueForKey:@"_tableRows"];
  NSArray<NSNumber *> *laidOut = [grid valueForKey:@"_columnWidths"];
  NSArray<NSNumber *> *moving = [grid valueForKey:@"_shownColumnWidths"];
  NSArray<NSNumber *> *shown = moving.count == laidOut.count ? moving : laidOut;
  NSArray<NSNumber *> *heights = [grid valueForKey:@"_rowHeights"];
  CGFloat paddingX = [[grid valueForKey:@"_horizontalCellPadding"] doubleValue];
  CGFloat paddingY = [[grid valueForKey:@"_verticalCellPadding"] doubleValue];
  BOOL linksAsMarkdown = [[table valueForKeyPath:@"config.copyLinksAsMarkdown"] boolValue];
  if (drawnRows.count != rows.count || heights.count != rows.count) {
    return @[];
  }
  NSMutableArray<T3TableHighlightCell *> *cells = [NSMutableArray array];
  // As the table joins its rendered text: a tab between cells and a newline after each row.
  NSUInteger at = 0;
  CGFloat y = 0;
  for (NSUInteger row = 0; row < rows.count && at < NSMaxRange(highlight.range); row++) {
    NSArray<NSAttributedString *> *texts = [drawnRows[row] valueForKey:@"cellTexts"];
    CGFloat height = heights[row].doubleValue;
    CGFloat x = 0;
    for (NSUInteger column = 0; column < rows[row].count; column++) {
      if (column >= texts.count || column >= laidOut.count) {
        return @[];
      }
      id data = rows[row][column];
      NSString *plain = [data valueForKey:@"plainText"] ?: @"";
      NSString *linked = linksAsMarkdown ? [data valueForKey:@"linkedPlainText"] : nil;
      NSUInteger length = (linked ?: plain).length;
      CGFloat width = shown[column].doubleValue;
      NSRange part = NSIntersectionRange(highlight.range, NSMakeRange(at, length));
      NSAttributedString *text = texts[column];
      if (part.length > 0 && text.length > 0) {
        NSRange local = NSMakeRange(part.location - at, part.length);
        NSRange drawn = T3DrawnRange(plain, text, linked ? T3PlainRange(linked, plain, local, nil) : local);
        CGFloat shift = (width - laidOut[column].doubleValue) * T3TextAnchor(text);
        T3TableHighlightCell *cell = [[T3TableHighlightCell alloc] init];
        cell.highlight = highlight;
        cell.text = text;
        cell.cellRect = CGRectMake(x, y, width, height);
        cell.textRect = CGRectMake(x + paddingX + shift, y + paddingY, laidOut[column].doubleValue - paddingX * 2,
                                   height - paddingY * 2);
        NSMutableArray<NSValue *> *boxes = [NSMutableArray array];
        for (NSValue *box in drawn.length > 0 ? T3LineBoxes(text, drawn, cell.textRect) : @[]) {
          [boxes addObject:@(CGRectInset(box.CGRectValue, -highlight.padding, -highlight.padding))];
        }
        cell.boxes = boxes;
        if (boxes.count > 0) {
          [cells addObject:cell];
        }
      }
      at += length + (column + 1 < rows[row].count ? 1 : 0);
      x += width;
    }
    at += 1;
    y += height;
  }
  return cells;
}

/// The highlight's box in grid coordinates, or null when the table shows none of it.
- (CGRect)boundsOfHighlight:(id<T3TextHighlight>)highlight
{
  CGRect bounds = CGRectNull;
  for (T3TableHighlightCell *cell in [self cellsForHighlight:highlight]) {
    bounds = CGRectUnion(bounds, cell.bounds);
  }
  return bounds;
}

- (void)setHighlights:(NSArray<id<T3TextHighlight>> *)highlights
{
  BOOL changed = ![_highlights isEqualToArray:highlights];
  _highlights = [highlights copy];
  if (highlights.count == 0) {
    _moved = NO;
  }
  NSArray<T3TableHighlightCell *> *cells = [self place];
  if (changed) {
    [self showLastCell:cells.lastObject];
  }
}

/// Puts the highlights where their text is now. Called again whenever the grid redraws.
- (NSArray<T3TableHighlightCell *> *)place
{
  NSMutableArray<T3TableHighlightCell *> *cells = [NSMutableArray array];
  CGRect frame = CGRectNull;
  for (id<T3TextHighlight> highlight in _highlights) {
    for (T3TableHighlightCell *cell in [self cellsForHighlight:highlight]) {
      [cells addObject:cell];
      frame = CGRectUnion(frame, CGRectIntersection(cell.bounds, cell.cellRect));
    }
  }
  if (cells.count == 0 || CGRectIsEmpty(frame)) {
    [_view removeFromSuperview];
    _view = nil;
    return @[];
  }
  if (_view == nil) {
    _view = [[T3TableHighlightView alloc] init];
    _view.opaque = NO;
    _view.backgroundColor = UIColor.clearColor;
    _view.userInteractionEnabled = NO;
  }
  _view.frame = CGRectIntegral(frame);
  _view.cells = cells;
  [_view setNeedsDisplay];
  // Under the spoilers, and back after a render, which drops the grid's subviews.
  if (_view.superview == nil) {
    [self.grid insertSubview:_view atIndex:0];
  }
  return cells;
}

/// Scrolls a table wider than the screen sideways to the cell of the word being read.
- (void)showLastCell:(T3TableHighlightCell *)cell
{
  UIScrollView *scroll = [self.table valueForKey:@"_scrollView"];
  if (cell == nil || ![scroll isKindOfClass:[UIScrollView class]]) {
    return;
  }
  if (!_watchesPan) {
    _watchesPan = YES;
    [scroll.panGestureRecognizer addTarget:self action:@selector(handlePan:)];
  }
  if (_moved || !scroll.scrollEnabled || scroll.tracking || scroll.decelerating) {
    return;
  }
  CGRect word = [self.grid convertRect:cell.bounds toView:scroll];
  CGRect shown = UIEdgeInsetsInsetRect(scroll.bounds, scroll.adjustedContentInset);
  if (CGRectGetMinX(word) >= CGRectGetMinX(shown) && CGRectGetMaxX(word) <= CGRectGetMaxX(shown)) {
    return;
  }
  CGFloat left = CGRectGetMinX([self.grid convertRect:cell.cellRect toView:scroll]);
  if (CGRectGetMaxX(word) > left + shown.size.width) {
    left = CGRectGetMinX(word) - 10;
  }
  UIEdgeInsets inset = scroll.adjustedContentInset;
  CGFloat furthest = scroll.contentSize.width + inset.right - scroll.bounds.size.width;
  CGFloat x = MAX(-inset.left, MIN(left - inset.left, furthest));
  [scroll setContentOffset:CGPointMake(x, scroll.contentOffset.y) animated:!UIAccessibilityIsReduceMotionEnabled()];
}

/// The reader chose a place in the table, so it follows the reading again.
- (void)resumeFollowing
{
  _moved = NO;
}

- (void)handlePan:(UIPanGestureRecognizer *)pan
{
  if (pan.state == UIGestureRecognizerStateBegan && _highlights.count > 0) {
    _moved = YES;
  }
}

@end

static void T3Apply(id self, SEL _cmd, NSArray<id<T3TextHighlight>> *highlights, UIView *block)
{
  if (![block isKindOfClass:tableClass]) {
    originalApply(self, _cmd, highlights, block);
    return;
  }
  [T3TableHighlighter highlighterForTable:block create:highlights.count > 0].highlights = highlights;
}

static CGRect T3HostRect(id self, SEL _cmd, id<T3TextHighlight> highlight, UIView *block, UIView *host)
{
  if ([block isKindOfClass:tableClass]) {
    T3TableHighlighter *highlighter = [T3TableHighlighter highlighterForTable:block create:NO];
    CGRect bounds = highlighter ? [highlighter boundsOfHighlight:highlight] : CGRectNull;
    if (!CGRectIsNull(bounds)) {
      return [highlighter.grid convertRect:bounds toView:host];
    }
  }
  return originalHostRect(self, _cmd, highlight, block, host);
}

/// The Markdown view that shows `view`, if it reports taps on its text now.
static UIView<T3MarkdownHost> *T3TapHost(UIView *view)
{
  for (UIView *host = view.superview; host != nil; host = host.superview) {
    if ([host isKindOfClass:hostClass]) {
      return [[host valueForKey:@"_enableTextPress"] boolValue] ? (UIView<T3MarkdownHost> *)host : nil;
    }
  }
  return nil;
}

static UIView *T3TableOfGrid(UIView *grid)
{
  UIView *view = grid;
  while (view != nil && ![view isKindOfClass:tableClass]) {
    view = view.superview;
  }
  return view;
}

/// Where a tap at `point` of the grid falls in the table's rendered text, or NSNotFound outside its
/// cells. A tap beside a cell's text takes the nearest character.
static NSUInteger T3TextIndexAtPoint(UIView *table, UIView *grid, CGPoint point)
{
  NSArray<NSArray *> *rows = [table valueForKey:@"_rows"];
  NSArray *drawnRows = [grid valueForKey:@"_tableRows"];
  NSArray<NSNumber *> *widths = [grid valueForKey:@"_columnWidths"];
  NSArray<NSNumber *> *heights = [grid valueForKey:@"_rowHeights"];
  CGFloat paddingX = [[grid valueForKey:@"_horizontalCellPadding"] doubleValue];
  CGFloat paddingY = [[grid valueForKey:@"_verticalCellPadding"] doubleValue];
  BOOL linksAsMarkdown = [[table valueForKeyPath:@"config.copyLinksAsMarkdown"] boolValue];
  if (drawnRows.count != rows.count || heights.count != rows.count) {
    return NSNotFound;
  }
  NSUInteger at = 0;
  CGFloat y = 0;
  for (NSUInteger row = 0; row < rows.count; row++) {
    CGFloat height = heights[row].doubleValue;
    BOOL inRow = point.y >= y && point.y < y + height;
    NSArray<NSAttributedString *> *texts = [drawnRows[row] valueForKey:@"cellTexts"];
    CGFloat x = 0;
    for (NSUInteger column = 0; column < rows[row].count; column++) {
      if (column >= texts.count || column >= widths.count) {
        return NSNotFound;
      }
      id data = rows[row][column];
      NSString *plain = [data valueForKey:@"plainText"] ?: @"";
      NSString *linked = linksAsMarkdown ? [data valueForKey:@"linkedPlainText"] : nil;
      CGFloat width = widths[column].doubleValue;
      if (inRow && point.x >= x && point.x < x + width) {
        NSAttributedString *text = texts[column];
        if (text.length == 0) {
          return at;
        }
        NSTextStorage *storage = T3LaidOut(text, width - paddingX * 2);
        NSLayoutManager *layout = storage.layoutManagers.firstObject;
        NSUInteger glyph = [layout glyphIndexForPoint:CGPointMake(point.x - x - paddingX, point.y - y - paddingY)
                                      inTextContainer:layout.textContainers.firstObject];
        NSUInteger drawn = MIN([layout characterIndexForGlyphAtIndex:glyph], text.length - 1);
        return at + T3PlainIndex(plain, linked, text, drawn);
      }
      at += (linked ?: plain).length + (column + 1 < rows[row].count ? 1 : 0);
      x += width;
    }
    if (inRow) {
      return NSNotFound;
    }
    at += 1;
    y += height;
  }
  return NSNotFound;
}

// Reports a tap on plain cell text as the library does for a paragraph. Links, images and spoilers
// keep their own.
static void T3HandleTap(UIView<T3TableGrid> *self, SEL _cmd, UITapGestureRecognizer *tap)
{
  CGPoint point = [tap locationInView:self];
  UIView<T3MarkdownHost> *host = tap.state == UIGestureRecognizerStateEnded ? T3TapHost(self) : nil;
  BOOL plain = host != nil && ![self hasHiddenSpoilerAtPoint:point] && [self itemAtPoint:point] == nil;
  originalHandleTap(self, _cmd, tap);
  UIView *table = plain ? T3TableOfGrid(self) : nil;
  NSUInteger index = table ? T3TextIndexAtPoint(table, self, point) : NSNotFound;
  if (index == NSNotFound) {
    return;
  }
  // The table's text alone would not tell two equal tables apart, so this reports the whole reply's.
  id coordinator = [host valueForKey:@"_highlightCoordinator"];
  NSUInteger block = [[coordinator valueForKey:@"_blockViews"] indexOfObjectIdenticalTo:table];
  NSArray *blocks = [coordinator valueForKey:@"renderedBlocks"];
  if (coordinator == nil || block >= blocks.count) {
    return;
  }
  [[T3TableHighlighter highlighterForGrid:self] resumeFollowing];
  [host emitTextPress:[[blocks[block] valueForKey:@"start"] integerValue] + (NSInteger)index
                 text:[coordinator valueForKey:@"renderedText"]];
}

// While taps on text are reported, a view around the Markdown must not take them as its own press.
static BOOL T3HasPressableItem(UIView *self, SEL _cmd, CGPoint point, BOOL includeImages)
{
  if (originalHasPressableItem(self, _cmd, point, includeImages)) {
    return YES;
  }
  UIView<T3TableGrid> *grid = [self valueForKey:@"_gridContainer"];
  CGPoint gridPoint = [self convertPoint:point toView:grid];
  return T3TapHost(self) != nil && [grid pointInside:gridPoint withEvent:nil] && [grid itemAtPoint:gridPoint] == nil;
}

// The grid calls this after each change to its rows, column widths or cell images.
static void T3GridSetNeedsDisplay(UIView *self, SEL _cmd)
{
  originalSetNeedsDisplay(self, _cmd);
  [[T3TableHighlighter highlighterForGrid:self] place];
}

static BOOL T3HasIvars(Class owner, NSArray<NSString *> *names)
{
  for (NSString *name in names) {
    if (class_getInstanceVariable(owner, name.UTF8String) == NULL) {
      return NO;
    }
  }
  return owner != Nil;
}

static BOOL T3HasGetters(Class owner, NSArray<NSString *> *names)
{
  for (NSString *name in names) {
    if (![owner instancesRespondToSelector:NSSelectorFromString(name)]) {
      return NO;
    }
  }
  return owner != Nil;
}

/// Taps are apart from the highlights, which still work if the library changes how it handles them.
static void T3InstallTaps(Class table, Class grid)
{
  Class host = NSClassFromString(@"EnrichedMarkdown");
  Class coordinator = NSClassFromString(@"ENRMHighlightCoordinator");
  SEL tap = NSSelectorFromString(@"handleTap:");
  SEL pressable = NSSelectorFromString(@"hasPressableItemAtPoint:includeImages:");
  if (!T3HasIvars(host, @[ @"_enableTextPress", @"_highlightCoordinator" ]) || !T3HasGetters(host, @[ @"emitTextPress:text:" ]) ||
      !T3HasGetters(table, @[ NSStringFromSelector(pressable) ]) ||
      !T3HasIvars(coordinator, @[ @"_blockViews" ]) ||
      !T3HasGetters(coordinator, @[ @"renderedText", @"renderedBlocks" ]) ||
      !T3HasGetters(NSClassFromString(@"ENRMRenderedTextBlock"), @[ @"start" ]) ||
      !T3HasGetters(grid, @[ NSStringFromSelector(tap), @"itemAtPoint:", @"hasHiddenSpoilerAtPoint:" ])) {
    NSLog(@"[T3ReadAloudTables] react-native-enriched-markdown changed; taps in tables are not reported.");
    return;
  }
  hostClass = host;
  originalHandleTap = (void *)class_getMethodImplementation(grid, tap);
  originalHasPressableItem = (void *)class_getMethodImplementation(table, pressable);
  method_setImplementation(class_getInstanceMethod(grid, tap), (IMP)T3HandleTap);
  method_setImplementation(class_getInstanceMethod(table, pressable), (IMP)T3HasPressableItem);
}

BOOL T3InstallReadAloudTables(void)
{
  static BOOL installed = NO;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    Class coordinator = NSClassFromString(@"ENRMHighlightCoordinator");
    Class table = NSClassFromString(@"TableContainerView");
    Class grid = NSClassFromString(@"ENRMTableIOSGridView");
    SEL apply = NSSelectorFromString(@"applyHighlights:toBlock:");
    SEL hostRect = NSSelectorFromString(@"hostRectOfHighlight:inBlock:host:");
    if (!T3HasGetters(coordinator, @[ NSStringFromSelector(apply), NSStringFromSelector(hostRect) ]) ||
        !T3HasGetters(table, @[ @"config" ]) || !T3HasIvars(table, @[ @"_rows", @"_gridContainer", @"_scrollView" ]) ||
        !T3HasIvars(grid, @[
          @"_tableRows", @"_columnWidths", @"_shownColumnWidths", @"_rowHeights", @"_horizontalCellPadding",
          @"_verticalCellPadding"
        ]) ||
        !T3HasGetters(NSClassFromString(@"TableCellData"), @[ @"plainText", @"linkedPlainText" ]) ||
        !T3HasGetters(NSClassFromString(@"ENRMTableIOSRowData"), @[ @"cellTexts" ]) ||
        !T3HasGetters(NSClassFromString(@"StyleConfig"), @[ @"copyLinksAsMarkdown" ]) ||
        !T3HasGetters(NSClassFromString(@"ENRMTextHighlight"), @[ @"range", @"color", @"borderRadius", @"padding" ])) {
      NSLog(@"[T3ReadAloudTables] react-native-enriched-markdown changed; tables are highlighted whole.");
      return;
    }
    tableClass = table;
    originalApply = (void *)class_getMethodImplementation(coordinator, apply);
    originalHostRect = (void *)class_getMethodImplementation(coordinator, hostRect);
    originalSetNeedsDisplay = (void *)class_getMethodImplementation(grid, @selector(setNeedsDisplay));
    method_setImplementation(class_getInstanceMethod(coordinator, apply), (IMP)T3Apply);
    method_setImplementation(class_getInstanceMethod(coordinator, hostRect), (IMP)T3HostRect);
    class_replaceMethod(grid, @selector(setNeedsDisplay), (IMP)T3GridSetNeedsDisplay, "v@:");
    T3InstallTaps(table, grid);
    installed = YES;
  });
  return installed;
}
