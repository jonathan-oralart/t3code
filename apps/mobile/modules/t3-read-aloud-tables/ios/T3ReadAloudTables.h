#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

#ifdef __cplusplus
extern "C" {
#endif

/// Makes react-native-enriched-markdown's tables draw highlights over the text they cover, and report
/// taps on their text through onTextPress. Returns NO, changing nothing, when the library no longer has the internals this reads.
BOOL T3InstallReadAloudTables(void);

#ifdef __cplusplus
}
#endif

NS_ASSUME_NONNULL_END
